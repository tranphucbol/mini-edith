import { splitPromptLines, textDifference } from "@/browser/chatgpt.ts";
import { MiniEdithError } from "@/core/errors.ts";
import { asRecord } from "@/services/assistant/frames.ts";
import type { NumberedSource } from "@/services/assistant/sources.ts";

/**
 * Pure readers over Perplexity's saved conversations, and the check that a turn it recorded is the turn mini-edith
 * sent. A conversation's own record also carries a write token and account details; only the fields named here
 * are ever read out of it.
 *
 * A field that is missing or of another shape is an error that names it, never an empty or shorter result:
 * these shapes are Perplexity's own and can change without notice.
 */

const area = "perplexity";

export interface PerplexityTurn {
  /** The turn's own id, which tells a new turn from the ones before it. */
  id: string;
  prompt: string;
  /** Empty until the turn is done, because a part of an answer reads like a whole one. */
  answer: string;
  /** One without a `url` is an uploaded file, or a number the answer shows and no source has. */
  sources: NumberedSource[];
  files: string[];
  /** The model id Perplexity recorded, such as `claude55sonnet`. */
  modelName?: string;
  /** That model's label, when the model list names it. */
  label?: string;
  /** `pro` or `basic` for Search, or Perplexity's own word for anything else, such as `asi` for Computer. */
  mode: string;
  state: "answering" | "done" | "failed";
  /** Perplexity's code for a failed turn, such as `RATE_LIMITED`. */
  error?: string;
  created?: string;
}

export interface PerplexityConversationSummary {
  id: string;
  title: string;
  updated?: string;
}

const searchModes: Readonly<Record<string, string>> = { copilot: "pro", concise: "basic" };
/** `search_mode` values that say no more than `mode` does. */
const plainSearch: ReadonlySet<string> = new Set(["search", "search_mode_unspecified"]);
const states: Readonly<Record<string, PerplexityTurn["state"]>> = {
  pending: "answering",
  completed: "done",
  failed: "failed",
  blocked: "failed",
};

/** Whether a turn was an ordinary Search turn, the only kind mini-edith sends or continues. */
export function isSearchMode(mode: string): boolean {
  return Object.values(searchModes).includes(mode);
}

export function unreadable(what: string): MiniEdithError {
  return refused(`Perplexity's page may have changed: ${what}.`);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function required(value: unknown, what: string): string {
  const found = text(value);
  if (found === undefined) throw unreadable(`${what} is missing`);
  return found;
}

function records(value: unknown, what: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw unreadable(`${what} is not a list`);
  return value.map((item) => {
    const record = asRecord(item);
    if (!record) throw unreadable(`${what} holds something unknown`);
    return record;
  });
}

/** Perplexity writes UTC times without a zone. */
function instant(value: unknown): string | undefined {
  const raw = text(value);
  if (raw === undefined) return undefined;
  const date = new Date(/(?:Z|[+-]\d\d:?\d\d)$/.test(raw) ? raw : `${raw}Z`);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Every number the answer shows as `[n]`, leaving out code and links, where brackets mean something else. */
function citedNumbers(answer: string): number[] {
  const prose = answer.replace(/(`{3,}|~{3,})[\s\S]*?(?:\1|$)/g, "").replace(/(`+)[^`]*\1/g, "");
  const numbers = [...prose.matchAll(/\[(\d{1,3})\](?!\()/g)].map((match) => Number(match[1]));
  return [...new Set(numbers)].filter((number) => number > 0);
}

/**
 * The results in the order the answer cites them: `[n]` is the nth, as Perplexity's own page counts.
 *
 * A number beyond the list keeps the answer and is listed without a source, because an answer can hold a
 * bracketed number that is no citation. Only a list that is missing altogether is an error.
 */
function readSources(blocks: readonly Record<string, unknown>[], answer: string): NumberedSource[] {
  let results: Record<string, unknown>[] | undefined;
  let elsewhere = false;
  for (const block of blocks) {
    if (block.intended_usage === "web_results") {
      results ??= [];
      results.push(...records(asRecord(block.web_result_block)?.web_results, "an answer's source list"));
    } else {
      const lists = asRecord(block.web_result_block ?? block.sources_mode_block);
      elsewhere ||= [lists?.web_results, lists?.rows].some((list) => Array.isArray(list) && list.length > 0);
    }
  }
  if (!results?.length && elsewhere) throw unreadable("an answer's sources are kept in an unknown place");
  const cited = citedNumbers(answer);
  if (!results && cited.length > 0) {
    throw unreadable(`the answer cites [${cited[0]}], and its list of sources is missing`);
  }
  const sources = (results ?? []).map((result, index) => readSource(result, index + 1));
  const beyond = cited.filter((number) => number > sources.length).sort((a, b) => a - b);
  return [...sources, ...beyond.map((number) => ({ number }))];
}

/** One result; the address of an uploaded file is private to the account, so it is left out. */
function readSource(result: Record<string, unknown>, number: number): NumberedSource {
  const title = text(result.name);
  const url = text(result.url);
  if (result.is_attachment !== true && url !== undefined && /^https?:\/\//.test(url)) {
    return { number, ...(title === undefined ? {} : { title }), url };
  }
  return { number, ...(title === undefined || title.includes("://") ? {} : { title }) };
}

/** The answer as Perplexity's own page puts it together: every piece of every `ask_text` block, in order. */
function readAnswer(blocks: readonly Record<string, unknown>[]): string {
  const texts = blocks.flatMap((block) => {
    if (block.intended_usage !== "ask_text" && block.markdown_block === undefined) return [];
    const markdown = asRecord(block.markdown_block);
    if (!markdown) throw unreadable("an answer's text block is empty");
    const { chunks, answer, progress } = markdown;
    if (progress === "IN_PROGRESS") throw unreadable("a finished turn's answer is still being written");
    if (chunks !== undefined && !(Array.isArray(chunks) && chunks.every((chunk) => typeof chunk === "string"))) {
      throw unreadable("an answer's pieces are not text");
    }
    const joined = chunks?.join("");
    const whole = typeof answer === "string" ? answer : undefined;
    return [{ joined, whole, main: block.intended_usage === "ask_text" }];
  });
  const main = texts.filter((block) => block.main);
  if (main.length > 1 && main.some((block) => !block.joined)) {
    throw unreadable("an answer is split over several blocks, and none is known to be whole");
  }
  if (main.some(({ joined, whole }) => joined && whole && joined.trim() !== whole.trim())) {
    throw unreadable("an answer is recorded in two versions");
  }
  const result = main
    .map((block) => block.joined || (block.whole ?? ""))
    .join("")
    .trim();
  if (result === "") throw unreadable("a finished turn has no answer text");
  if (texts.some((block) => !block.main && !result.includes((block.joined || (block.whole ?? "")).trim()))) {
    throw unreadable("an answer has text outside its main block");
  }
  return result;
}

/** The name at the end of an attachment's address, or the name itself. */
function fileName(value: unknown): string {
  const raw = text(value) ?? text(asRecord(value)?.name) ?? text(asRecord(value)?.url) ?? "";
  const last =
    raw
      .replace(/[?#].*$/, "")
      .split("/")
      .at(-1) ?? "";
  let name = last;
  try {
    name = decodeURIComponent(last);
  } catch {
    // A name with a bare percent sign is not encoded.
  }
  return required(name, "an attachment's name");
}

function readMode(entry: Record<string, unknown>): string {
  const mode = required(entry.mode, "a turn's mode").toLowerCase();
  const special = text(entry.search_mode)?.toLowerCase();
  if (special !== undefined && !plainSearch.has(special)) return special;
  return searchModes[mode] ?? mode;
}

function readTurn(entry: Record<string, unknown>): PerplexityTurn {
  const id = required(entry.backend_uuid, "a turn's id");
  const status = required(entry.status, "a turn's status").toLowerCase();
  const state = Object.hasOwn(states, status) ? states[status] : undefined;
  if (state === undefined) throw unreadable("a turn's status is unknown");
  // A turn without files has no such field at all.
  const attachments = entry.attachments ?? [];
  if (!Array.isArray(attachments)) throw unreadable("a turn's attachments are not a list");
  const answer = state === "done" ? readAnswer(records(entry.blocks, "a turn's answer")) : "";
  const modelName = text(entry.display_model);
  const error = text(entry.error_code) ?? (status === "blocked" ? "BLOCKED" : undefined);
  const created = instant(entry.entry_created_datetime) ?? instant(entry.updated_datetime);
  return {
    id,
    prompt: required(entry.query_str, "a turn's question"),
    answer,
    sources: state === "done" ? readSources(records(entry.blocks, "a turn's answer"), answer) : [],
    files: attachments.map(fileName),
    ...(modelName === undefined ? {} : { modelName }),
    mode: readMode(entry),
    state,
    ...(error === undefined ? {} : { error }),
    ...(created === undefined ? {} : { created }),
  };
}

export interface PerplexityConversation {
  title?: string;
  /** Oldest first. */
  turns: PerplexityTurn[];
}

/** One page of a saved conversation, and where the next one starts. */
export function readConversation(body: unknown): PerplexityConversation & { next?: string } {
  const reply = asRecord(body);
  if (text(reply?.status)?.toLowerCase() !== "success") throw unreadable("a conversation did not read as a success");
  const entries = records(reply?.entries, "a conversation's turns");
  const title = text(entries[0]?.thread_title);
  if (reply?.next_cursor !== null && typeof reply?.next_cursor !== "string") {
    throw unreadable("a conversation does not say if it goes on");
  }
  const next = text(reply.next_cursor);
  if (next === undefined && reply.has_next_page === true) {
    throw unreadable("a conversation goes on, and does not say where");
  }
  return {
    ...(title === undefined ? {} : { title }),
    turns: entries.map(readTurn),
    ...(next === undefined ? {} : { next }),
  };
}

/** One page of the conversation list; Perplexity can mix Computer tasks into it, which are left out. */
export function readConversationList(body: unknown): { conversations: PerplexityConversationSummary[]; more: boolean } {
  const items = records(body, "the conversation list");
  const more = items[0]?.has_next_page;
  if (items.length > 0 && typeof more !== "boolean") throw unreadable("the conversation list does not say if it ends");
  const conversations = items.flatMap((item) => {
    const id = required(item.slug ?? item.uuid, "a listed conversation's id");
    if (typeof item.title !== "string") throw unreadable("a listed conversation's title is missing");
    if (required(item.mode, "a listed conversation's mode").toLowerCase() === "asi") return [];
    const updated = instant(item.last_query_datetime);
    return [{ id, title: item.title || "(untitled)", ...(updated === undefined ? {} : { updated }) }];
  });
  return { conversations, more: more === true };
}

/** A prompt without what a text field may change: the form of line breaks, spaces at line ends, and composition. */
function comparable(prompt: string): string {
  return splitPromptLines(prompt)
    .map((line) => line.trimEnd())
    .join("\n")
    .trim()
    .normalize("NFC");
}

export function promptDifference(prompt: string, recorded: string): string | undefined {
  return textDifference(comparable(prompt), comparable(recorded));
}

/** Throws unless the conversation can take another turn: it was read, and its last turn is a finished Search turn. */
export function requireContinuable(conversation: PerplexityConversation, id: string): void {
  const last = conversation.turns.at(-1);
  if (!last) throw refused(`Perplexity shows no earlier turn of ${id}, so it cannot be continued.`);
  if (last.state === "answering") throw refused(`Perplexity is still answering in ${id}.`);
  if (!isSearchMode(last.mode)) {
    throw refused(`${id} last ran in Perplexity's ${last.mode} mode; mini-edith continues Search conversations only.`);
  }
}

export interface ExpectedTurn {
  prompt: string;
  files: readonly string[];
  /** The label of the model the prompt named; absent when the account's own choice was kept. */
  label?: string;
}

/** Throws unless `turn` is the turn mini-edith sent, answered, as Perplexity recorded it. */
export function verifyTurn(turn: PerplexityTurn, expected: ExpectedTurn): void {
  const difference = promptDifference(expected.prompt, turn.prompt);
  if (difference !== undefined) throw refused(`Perplexity recorded another prompt than the one given: ${difference}.`);
  const others = [...turn.files];
  // The exact names first, so that a name compared by its extension cannot take the record of another file.
  const exact = expected.files.filter((name) => plainName(name) !== undefined);
  for (const name of [...exact, ...expected.files.filter((name) => plainName(name) === undefined)]) {
    const index = others.findIndex((other) => isSameFile(name, other));
    if (index < 0) throw refused(`Perplexity did not record the attached file ${name}.`);
    others.splice(index, 1);
  }
  if (others.length > 0) throw refused("Perplexity recorded a file the prompt did not name.");
  if (!isSearchMode(turn.mode)) throw refused(`Perplexity ran the prompt in its ${turn.mode} mode, not in Search.`);
  if (turn.error === "RATE_LIMITED") {
    throw new MiniEdithError("PERPLEXITY_LIMIT_REACHED", limitMessage, { area });
  }
  if (turn.state === "failed") {
    throw refused(`Perplexity failed to answer${turn.error === undefined ? "" : ` (${turn.error})`}.`);
  }
  if (expected.label !== undefined && turn.label !== expected.label) {
    throw refused(`The turn used ${turn.label ?? turn.modelName ?? "an unnamed model"}, not ${expected.label}.`);
  }
}

/**
 * Whether `recorded` is the name Perplexity stores `given` under: "Résumé (1).txt" becomes "Resume-1.txt".
 *
 * It spells other scripts and symbols in Latin letters, "日本語.txt" as "Ri-Ben-Yu.txt" and "5€.txt" as "5EUR.txt",
 * so those compare by extension only; the composer already showed the exact name before the send.
 */
function isSameFile(given: string, recorded: string): boolean {
  const plain = plainName(given);
  if (plain !== undefined) return plain === latinLetters(recorded);
  const extension = (name: string) => /\.[^.]*$/.exec(name)?.[0].toLowerCase();
  return extension(given) === extension(recorded);
}

/** The Latin letters and digits of `name`, or nothing when it has other letters, digits, or symbols. */
function plainName(name: string): string | undefined {
  const latin = name.normalize("NFD").replace(/đ/gi, "d");
  return /(?![a-z0-9])[\p{L}\p{N}\p{S}]/iu.test(latin) ? undefined : latinLetters(latin);
}

function latinLetters(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export const limitMessage =
  "Perplexity says this account's allowance is used up. See what is left with: mini-edith perplexity usage";

/** Throws unless the answer names a web page; `--search` asserts the outcome, as Gemini's does. */
export function requireGrounding(turn: PerplexityTurn, conversation: string): void {
  if (turn.sources.some((source) => source.url !== undefined)) return;
  throw new MiniEdithError(
    "PERPLEXITY_NOT_GROUNDED",
    `The answer names no source; read it with: mini-edith perplexity read ${conversation}`,
    { area },
  );
}

function refused(message: string): MiniEdithError {
  return new MiniEdithError("UPSTREAM_ERROR", message, { area });
}
