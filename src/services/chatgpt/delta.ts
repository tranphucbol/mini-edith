/**
 * Reassembles a ChatGPT answer from the `text/event-stream` body of `POST /backend-api/f/conversation`.
 *
 * The stream is not a sequence of complete messages. It is a mutation log against a message tree, and
 * under `delta_encoding "v1"` the operation and pointer fields are **sticky**: a frame carrying only `v`
 * inherits `o` and `p` from the last frame that named them. An applier that requires `o` on every frame
 * finds a small fraction of the operations and still produces fluent, well-formed, badly truncated prose
 * with nothing raised. That failure mode is the reason this module exists as pure, separately tested code
 * rather than as part of the browser owner. See docs/decisions/011_chatgpt_prompting.md.
 */

/** The tree mutations the stream carries. `patch` is a batch of the others in one frame. */
export type DeltaOperation = "add" | "append" | "replace" | "remove" | "patch";

export interface ChatGptReferenceItem {
  title?: string;
  url?: string;
  attribution?: string;
  pub_date?: number | null;
  snippet?: string;
}

/**
 * One citation. References arrive provisional — `type: "hidden"`, `invalid: true`, empty `safe_urls` —
 * and are corrected by later operations, so only the final state of one of these is meaningful.
 */
export interface ChatGptContentReference {
  type?: string;
  invalid?: boolean;
  matched_text?: string;
  start_idx?: number;
  end_idx?: number;
  safe_urls?: string[];
  items?: ChatGptReferenceItem[];
  alt?: string | null;
}

/** One search result a `cite` span can name, by `ref_id`. */
export interface ChatGptSearchResult {
  url?: string;
  title?: string;
  attribution?: string;
  pub_date?: number | null;
  ref_id?: ChatGptRefId;
}

export interface ChatGptSearchResultGroup {
  domain?: string;
  entries?: ChatGptSearchResult[];
}

/** A search or image reference by its parts, `turn743795image0` spelled out. */
export interface ChatGptRefId {
  turn_index?: number;
  ref_type?: string;
  ref_index?: number;
}

/** One image an `AsyncImage` component resolved to. */
export interface ChatGptGenUiImage {
  /** The page the image was found on. */
  url?: string;
  /** The image itself, proxied by OpenAI. */
  content_url?: string;
  title?: string;
  /** Set when the component named an image search. */
  image_search_query?: string;
  /** Set when the component named an image result by reference. */
  refs?: ChatGptRefId[];
  content_size?: { width?: number; height?: number };
}

/** One source a `Cite` component resolved to. */
export interface ChatGptGenUiCiteItem {
  url?: string;
  /** `turn743795search0`. */
  ref_id?: string;
  title?: string;
  source_label?: string;
  pub_timestamp?: number | null;
}

export interface ChatGptGenUiComponentResult {
  status?: string;
  componentName?: string;
  state?: { images?: ChatGptGenUiImage[]; items?: ChatGptGenUiCiteItem[] };
}

/**
 * `metadata.model_dil_v2`, carried by an answer written in the generative-UI format: JSX-like markup
 * (`<Cite ref=…/>`, `<AsyncImage query=…/>`, layout tags) instead of Markdown.
 */
export interface ChatGptGenUi {
  /** ChatGPT's own Markdown rendition of the answer, with the older sentinel spans. */
  fallbackMarkdown?: string;
  appData?: { opGenui?: { componentResults?: Record<string, ChatGptGenUiComponentResult> } };
}

/** The `@Web search` pill's range in a stored user message, in the camelCase that field really uses. */
export interface ChatGptSymbolOffset {
  startIndex?: number;
  endIndex?: number;
}

export interface ChatGptMessage {
  id?: string;
  author?: { role?: string };
  content?: { content_type?: string; parts?: unknown[] };
  /**
   * One shape for the streamed and the stored message rather than two that drift. The last three
   * fields were measured only on stored `mapping` nodes, and `src/services/chatgpt/transcript.ts`
   * needs all three: the preamble flag is the only thing separating an answer from the model's
   * thinking-out-loud, and the other two are what make a stored turn readable at all.
   */
  metadata?: {
    content_references?: ChatGptContentReference[];
    safe_urls?: string[];
    /** True on an assistant text node that narrates the model's own progress rather than answering. */
    is_thinking_preamble_message?: boolean;
    /** Carries `"search"` on a user turn that requested web search. */
    system_hints?: string[];
    serialization_metadata?: { custom_symbol_offsets?: ChatGptSymbolOffset[] };
    /**
     * True on a final answer the web app does not draw. Measured December 12, 2026 on two stored
     * conversations: after a long answer the model emitted a second `final` message repeating the
     * first one's tail, and only this flag kept it off the page.
     */
    is_visually_hidden_from_conversation?: boolean;
    /** The sources a searched answer's `cite` spans name by `turn<N><kind><K>`. */
    search_result_groups?: ChatGptSearchResultGroup[];
    /** The generative-UI answer format; see `src/services/chatgpt/genui.ts`. */
    model_dil_v2?: ChatGptGenUi;
  };
  recipient?: string;
  status?: string;
}

export interface ChatGptMessageEnvelope {
  message?: ChatGptMessage;
  conversation_id?: string;
}

/** A side-channel frame, identified by carrying a `type`. These are not tree mutations. */
export interface ChatGptSideChannelFrame {
  type: string;
  conversation_id?: string;
  [field: string]: unknown;
}

export interface ChatGptStream {
  /** Every message envelope the stream installed, in arrival order. */
  messages: ChatGptMessageEnvelope[];
  /** The side-channel frames, kept so callers can read `conversation_id` and completion. */
  frames: ChatGptSideChannelFrame[];
}

type Mutable = Record<string, unknown> | unknown[];

/** JSON-pointer segments, with the two escapes RFC 6901 defines. */
function segments(pointer: string): string[] {
  if (pointer === "") return [];
  return pointer
    .split("/")
    .slice(1)
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
}

/** Resolves a pointer's container and final key, or undefined when the path does not exist. */
function locate(root: Mutable, pointer: string): { node: Mutable; key: string } | undefined {
  const parts = segments(pointer);
  if (parts.length === 0) return undefined;
  let node: unknown = root;
  for (const part of parts.slice(0, -1)) {
    if (node === null || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  if (node === null || typeof node !== "object") return undefined;
  return { node: node as Mutable, key: parts[parts.length - 1] };
}

function read(node: Mutable, key: string): unknown {
  return (node as Record<string, unknown>)[key];
}

function write(node: Mutable, key: string, value: unknown): void {
  (node as Record<string, unknown>)[key] = value;
}

/**
 * `append` is polymorphic in the **target's runtime type**, not in the pointer: string concatenation for
 * streamed answer text, array extension for `safe_urls` and `content_references`, and object key-merge for
 * a single reference gaining its `items` and `status`. Dispatching on anything but the existing value
 * corrupts the tree.
 */
function append(node: Mutable, key: string, value: unknown): void {
  const existing = read(node, key);
  if (typeof existing === "string") {
    write(node, key, existing + String(value));
    return;
  }
  if (Array.isArray(existing)) {
    write(node, key, existing.concat(value as never));
    return;
  }
  if (existing !== null && typeof existing === "object") {
    Object.assign(existing, value as object);
    return;
  }
  write(node, key, value);
}

function applyOperation(root: Mutable, operation: string, pointer: string, value: unknown): void {
  // A `patch` carries a batch of operations whose own `o` and `p` default the same way the outer ones do.
  if (operation === "patch") {
    if (!Array.isArray(value)) return;
    for (const inner of value as Array<{ o?: string; p?: string; v?: unknown }>) {
      applyOperation(root, inner.o ?? "patch", inner.p ?? "", inner.v);
    }
    return;
  }
  const target = locate(root, pointer);
  if (!target) return;
  switch (operation) {
    case "add":
    case "replace":
      write(target.node, target.key, value);
      return;
    case "append":
      append(target.node, target.key, value);
      return;
    case "remove":
      if (Array.isArray(target.node)) target.node.splice(Number(target.key), 1);
      else delete target.node[target.key];
      return;
    default:
      return;
  }
}

/**
 * Applies a whole recorded stream and returns its final state.
 *
 * Reading only the final state is deliberate: it makes the provisional-then-corrected lifecycle of a
 * citation resolve itself, so no caller has to reconcile a half-built reference.
 */
export function applyStream(raw: string): ChatGptStream {
  const messages: ChatGptMessageEnvelope[] = [];
  const frames: ChatGptSideChannelFrame[] = [];
  let current: Mutable | undefined;
  let lastOperation: string | undefined;
  let lastPointer: string | undefined;
  // Messages by their stream index `c`. Measured on a turn that read an uploaded file: the stream then
  // interleaves several messages, and each frame names the one it mutates with `c`, sticky like `o` and
  // `p`. Applying every frame to the last-installed message instead splices the answer's text into
  // system and commentary messages and returns fragments. A frame without `c`, or with one naming no
  // installed message, keeps mutating the current message.
  const byChannel = new Map<number, Mutable>();

  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const payload = line.slice(6);
    if (payload === "[DONE]") break;

    let frame: unknown;
    try {
      frame = JSON.parse(payload);
    } catch {
      continue;
    }
    // The `delta_encoding` frame is a bare JSON string, and arrays are never top-level frames.
    if (frame === null || typeof frame !== "object" || Array.isArray(frame)) continue;
    const record = frame as Record<string, unknown>;

    if (typeof record.type === "string") {
      frames.push(record as ChatGptSideChannelFrame);
      continue;
    }

    const operation = (record.o as string | undefined) ?? lastOperation;
    const pointer = (record.p as string | undefined) ?? lastPointer;
    if (record.o !== undefined) lastOperation = record.o as string;
    if (record.p !== undefined) lastPointer = record.p as string;
    if (operation === undefined || pointer === undefined) continue;

    const channel = typeof record.c === "number" ? record.c : undefined;

    // `add` at the root installs a new message envelope rather than mutating the current one.
    if (operation === "add" && pointer === "") {
      current = structuredClone(record.v) as Mutable;
      messages.push(current as ChatGptMessageEnvelope);
      if (channel !== undefined) byChannel.set(channel, current);
      continue;
    }
    if (channel !== undefined) current = byChannel.get(channel) ?? current;
    if (current === undefined) continue;
    applyOperation(current, operation, pointer, record.v);
  }

  return { messages, frames };
}

/** Concatenates the string parts of a message, which is how streamed answer text accumulates. */
export function messageText(envelope: ChatGptMessageEnvelope): string {
  const parts = envelope.message?.content?.parts ?? [];
  return parts.filter((part): part is string => typeof part === "string").join("");
}

/**
 * Picks the answer out of every reconstructed message.
 *
 * Selection is by role and recipient, never by position: one prompt reconstructs many envelopes, including
 * hidden system messages, a developer message from a prefetcher, and the echoed user turn. `recipient`
 * must be `all`, which is what distinguishes a reply to the user from a call addressed to a tool.
 */
export function selectAnswer(stream: ChatGptStream): ChatGptMessageEnvelope | undefined {
  const candidates = stream.messages.filter(
    (envelope) =>
      envelope.message?.author?.role === "assistant" &&
      envelope.message?.recipient === "all" &&
      messageText(envelope).trim().length > 0,
  );
  if (candidates.length === 0) return undefined;
  // A retried or continued turn can leave more than one; the longest is the delivered answer.
  return candidates.reduce((best, envelope) =>
    messageText(envelope).length > messageText(best).length ? envelope : best,
  );
}

/** The conversation this stream belongs to, from whichever frame carried it. */
export function conversationId(stream: ChatGptStream): string | undefined {
  for (const frame of stream.frames) {
    if (typeof frame.conversation_id === "string") return frame.conversation_id;
  }
  for (const envelope of stream.messages) {
    if (typeof envelope.conversation_id === "string") return envelope.conversation_id;
  }
  return undefined;
}
