import { stripPillPrefix } from "@/browser/chatgpt.ts";
import { formatImages, formatSources, resolveCitations, type ChatGptCitation, type ChatGptImage } from "./citations.ts";
import { messageText, type ChatGptMessage, type ChatGptMessageEnvelope } from "./delta.ts";

/**
 * Reads a stored ChatGPT conversation into the transcript a caller asked for.
 *
 * Pure and Chromium-free, like `delta.ts` and `citations.ts` beside it: the browser fetches
 * `/backend-api/conversations` and `/backend-api/conversation/<id>` from inside the held page and hands
 * the parsed body here, so every shape decision below is tested against a recorded fixture rather than
 * against a live account. See docs/decisions/014_chatgpt_conversation_reads_and_named_sessions.md.
 */

/** One row of `GET /backend-api/conversations`. `mapping` is null in list form, so it is not carried. */
export interface ChatGptConversationSummary {
  id: string;
  title: string;
  /** `update_time` as an ISO-8601 instant, whichever of the two measured encodings it arrived in. */
  updated: string;
  archived: boolean;
}

/** Named for the collision: `ChatGptTurn` in `src/browser/chatgpt.ts` is a send result, not a read one. */
export interface ChatGptTranscriptTurn {
  role: "user" | "assistant";
  text: string;
  citations: readonly ChatGptCitation[];
  images: readonly ChatGptImage[];
  /** Whether the exchange this turn belongs to carried the web-search hint. */
  searched: boolean;
}

export interface ChatGptTranscript {
  conversation: string;
  title: string;
  turns: ChatGptTranscriptTurn[];
}

/** A `mapping` entry. The tree shape is the whole reason `readTranscript` walks rather than iterates. */
interface ChatGptMappingNode {
  id?: string;
  message?: ChatGptMessage | null;
  parent?: string | null;
  children?: unknown;
}

/** Shown for a conversation the app never titled, so a table row is never blank. */
export const untitledConversation = "(untitled)";

/**
 * Bounds the parent walk, so a `mapping` whose `parent` links form a cycle fails loudly rather than
 * hanging the daemon. A conversation of this many nodes is already far past anything readable.
 */
const maxChainLength = 10_000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/**
 * Renders whichever of the two measured timestamp encodings arrived.
 *
 * The list and detail endpoints were not measured agreeing on this field's type — epoch seconds in one
 * form, an ISO-8601 string in the other — so accepting only one silently renders every row empty.
 */
function instant(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value * 1000);
    return Number.isNaN(date.getTime()) ? "" : date.toISOString();
  }
  if (typeof value !== "string" || value === "") return "";
  // A bare local timestamp with no zone is what the list endpoint was measured returning; `Date` reads
  // it as local time, so the `Z` makes the reading explicit rather than dependent on the reader's zone.
  const parsed = new Date(/(?:Z|[+-]\d{2}:?\d{2})$/.test(value) ? value : `${value}Z`);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
}

export function readConversationList(raw: unknown): ChatGptConversationSummary[] {
  const body = asRecord(raw);
  const items = Array.isArray(body?.items) ? body.items : [];
  const summaries: ChatGptConversationSummary[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (!record || typeof record.id !== "string" || record.id === "") continue;
    const title = typeof record.title === "string" && record.title !== "" ? record.title : untitledConversation;
    summaries.push({
      id: record.id,
      title,
      updated: instant(record.update_time),
      archived: record.is_archived === true,
    });
  }
  return summaries;
}

/**
 * The live chain of nodes, oldest first.
 *
 * Walked from `current_node` up `parent` and reversed, never iterated in `mapping` key order: `mapping`
 * is a tree, and every edited prompt or regenerated answer leaves an abandoned branch in it. Key-order
 * iteration returns those branches interleaved with the live one, producing a transcript that reads as
 * though the same question had been asked several times — fluent, well-formed, and wrong, which is the
 * same class of silent corruption the sticky delta encoding produced in `delta.ts`.
 */
function liveChain(mapping: Record<string, unknown>, currentNode: string): ChatGptMappingNode[] {
  const chain: ChatGptMappingNode[] = [];
  const seen = new Set<string>();
  let id: string | undefined = currentNode;
  while (id !== undefined && !seen.has(id) && chain.length < maxChainLength) {
    seen.add(id);
    const node = asRecord(mapping[id]) as ChatGptMappingNode | undefined;
    if (!node) break;
    chain.push(node);
    id = typeof node.parent === "string" ? node.parent : undefined;
  }
  return chain.reverse();
}

function systemHints(message: ChatGptMessage): string[] {
  const hints = message.metadata?.system_hints;
  return Array.isArray(hints) ? hints.filter((hint): hint is string => typeof hint === "string") : [];
}

/**
 * Decides whether one node is a turn, and renders it if so.
 *
 * Role, recipient, and content type are three independent filters and each is load-bearing. A sampled
 * conversation carried `assistant/all/thoughts` and `assistant/all/reasoning_recap`, which role and
 * recipient alone admit — that is the model's private reasoning, and only the content-type check keeps
 * it out. It also carried `tool/all/text`, which content type and recipient alone admit — that is raw
 * search output, and only the role check keeps it out.
 *
 * Thinking preambles need their own exclusion. Three of the four `assistant/all/text` nodes on the live
 * chain carried `is_thinking_preamble_message: true`, so keeping every text node reports four answers to
 * one question. `selectAnswer`'s longest-wins heuristic cannot be reused here, because a transcript has
 * many turns and "longest overall" is meaningless across them.
 */
function readTurn(
  message: ChatGptMessage,
  searched: boolean,
  onWarning?: (reason: string) => void,
): ChatGptTranscriptTurn | undefined {
  const role = message.author?.role;
  if (role !== "user" && role !== "assistant") return undefined;
  if (message.recipient !== "all") return undefined;
  if (message.content?.content_type !== "text") return undefined;
  if (role === "assistant" && message.metadata?.is_thinking_preamble_message === true) return undefined;
  // The web app does not draw it; kept, it repeats the previous answer's tail as a second answer.
  if (message.metadata?.is_visually_hidden_from_conversation === true) return undefined;

  // The pill is removed before the citation pass, not after: `custom_symbol_offsets` indexes the stored
  // part verbatim, while `resolveCitations` trims and splices, so stripping second would apply stale
  // offsets. Note the casing trap the two carry — `custom_symbol_offsets` is camelCase
  // `startIndex`/`endIndex` while `content_references` is snake_case `start_idx`/`end_idx`, both on the
  // same message; normalizing either to match the other breaks it.
  const offsets = message.metadata?.serialization_metadata?.custom_symbol_offsets ?? [];
  const envelope: ChatGptMessageEnvelope =
    offsets.length === 0
      ? { message }
      : {
          message: {
            ...message,
            content: { ...message.content, parts: [stripPillPrefix(messageText({ message }), offsets)] },
          },
        };
  const resolved = resolveCitations(envelope, onWarning);
  return { role, text: resolved.answer, citations: resolved.citations, images: resolved.images, searched };
}

export function readTranscript(raw: unknown, onWarning?: (reason: string) => void): ChatGptTranscript {
  const detail = asRecord(raw);
  const mapping = asRecord(detail?.mapping);
  const currentNode = typeof detail?.current_node === "string" ? detail.current_node : undefined;
  if (!detail || !mapping || currentNode === undefined) {
    throw new Error("ChatGPT returned no readable conversation. Check the id with: mini-edith chatgpt list");
  }

  const turns: ChatGptTranscriptTurn[] = [];
  // Carried forward from the user turn that opened the exchange, because only the stored user message
  // records the hint. Read per node instead, every assistant answer reports `searched: false` beside the
  // citations that prove otherwise.
  let searched = false;
  for (const node of liveChain(mapping, currentNode)) {
    const message = node.message;
    if (!message) continue;
    if (message.author?.role === "user") searched = systemHints(message).includes("search");
    const turn = readTurn(message, searched, onWarning);
    if (turn) turns.push(turn);
  }

  const conversation = typeof detail.conversation_id === "string" ? detail.conversation_id : currentNode;
  const title = typeof detail.title === "string" && detail.title !== "" ? detail.title : untitledConversation;
  return { conversation, title, turns };
}

/** One message of a stored conversation by id, from any branch, or undefined when it is not there. */
export function storedMessage(raw: unknown, id: string): ChatGptMessage | undefined {
  const mapping = asRecord(asRecord(raw)?.mapping);
  if (!mapping) return undefined;
  for (const value of Object.values(mapping)) {
    const node = asRecord(value) as ChatGptMappingNode | undefined;
    if (node?.message?.id === id) return node.message;
  }
  return undefined;
}

/** Renders a transcript as speaker-prefixed turns with each answer's sources beneath it. */
export function formatTranscript(transcript: ChatGptTranscript): string {
  const blocks = transcript.turns.map((turn) => {
    const speaker = turn.role === "user" ? "You" : "ChatGPT";
    const blocks = [turn.text, formatSources(turn.citations), formatImages(turn.images)].filter(Boolean);
    return `${speaker}:\n${blocks.join("\n\n")}`;
  });
  return [`${transcript.title} (${transcript.conversation})`, ...blocks].join("\n\n");
}
