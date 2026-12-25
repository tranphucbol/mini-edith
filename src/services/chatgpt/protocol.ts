import type { ChatGptConversationSummary, ChatGptTranscriptTurn } from "./transcript.ts";
import type { ChatGptCitation, ChatGptImage } from "./citations.ts";
import { sessionNamePattern } from "@/services/assistant/session-store.ts";
import type { MiniEdithErrorCode } from "@/core/errors.ts";
import { parseJobId, parseJobLimit, type JobRecord, type JobSummary } from "@/services/assistant/jobs.ts";

/**
 * The wire format between `mini-edith chatgpt prompt` and the `mini-edith chatgpt serve` daemon.
 *
 * Newline-delimited JSON, one frame per message. Answers contain newlines and backticks, but
 * `JSON.stringify` escapes them, so a bare `\n` remains an unambiguous frame boundary.
 */

/** Bumped when a field changes meaning, so a stale client is told to restart rather than misread a reply. */
export const protocolVersion = 7;

/**
 * The largest generated image the daemon will fetch, in bytes.
 *
 * A cap rather than a guideline: the bytes cross the socket base64-encoded inside one frame, and
 * `decodeFrames` accumulates a frame as a single string before parsing it, so an unbounded file becomes
 * unbounded memory in *two* processes. A measured PNG was 930570 bytes, so 32 MB leaves ample room while
 * still refusing a pathological one. Checked against `file_size_bytes` before the download hop runs, so
 * the refusal costs no transfer.
 */
export const maxImageBytes = 32 * 1024 * 1024;

/**
 * How many files one prompt may attach, and how large they may be.
 *
 * The count is chatgpt.com's, measured on Nov 14 2026: twenty files in one message uploaded and were
 * read, while a twenty-first made the composer drop the whole selection without starting any upload.
 * The byte caps are mini-edith's, and tighter than the site's: the files cross the socket base64-encoded
 * inside one frame, like `maxImageBytes`, so the total bounds that frame.
 */
export const maxFiles = 20;
export const maxFileBytes = 20 * 1024 * 1024;
export const maxTotalFileBytes = 50 * 1024 * 1024;

/** One attached file as it crosses the socket. */
export interface ChatGptFilePayload {
  /** The base name the composer shows and the model sees; never a path. */
  name: string;
  mimeType?: string;
  /** The file's bytes, base64-encoded. */
  data: string;
}

/**
 * The name of the unnamed default session.
 *
 * Every prompt binds to some session, so `--continue` with no `--session` resolves against this one and
 * behaves as a single remembered conversation.
 */
export const defaultSessionName = "default";

/**
 * What a session may be called.
 *
 * Deliberately narrow, and the narrowness is the safety property rather than tidiness. `--session` takes
 * a value and sits beside `prompt`'s free-text operand, so a forgotten name in
 * `mini-edith chatgpt prompt --session "how do I ..."` would otherwise bind a session named after the prompt
 * and send nothing. No name may contain a space, so that mistake is refused instead of absorbed.
 */
export { sessionNamePattern };

/** The hosts whose `/c/<id>` address names a conversation. */
const conversationHosts = new Set(["chatgpt.com", "chat.openai.com"]);

/**
 * The conversation id a caller named, by id or by the address the browser shows for it,
 * `https://chatgpt.com/c/<id>` or a custom GPT's `…/g/<gpt>/c/<id>`. Anything else is returned as given.
 */
export function conversationIdOf(value: string): string {
  const trimmed = value.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return trimmed;
  }
  if (!conversationHosts.has(url.hostname.replace(/^www\./u, ""))) return trimmed;
  const match = /(?:^|\/)c\/([^/]+)\/?$/u.exec(url.pathname);
  return match?.[1] ?? trimmed;
}

export interface PromptRequest {
  kind: "prompt";
  version: number;
  prompt: string;
  search: boolean;
  archive: boolean;
  /** Absent opens a new thread; `true` continues the session's thread; a string continues that conversation. */
  follow?: true | string;
  /** Binds the turn to a named thread; absent means the unnamed default. */
  session?: string;
  /** Rebinds the named session to a fresh thread before sending. */
  fresh?: true;
  /** Uploaded into the composer before the prompt is typed; absent attaches nothing. */
  files?: readonly ChatGptFilePayload[];
  timeoutMs?: number;
}

/**
 * One image turn.
 *
 * Separate from `PromptRequest` rather than a flag on it, because the two have different completion
 * contracts: a prompt is done when its stream closes, and an image is not — the stream closes carrying
 * no image at all, and the file arrives roughly half a minute later. Decision 015 records the
 * measurement. No `search` field: the Create image tool and the Web search tool are alternatives in the
 * same composer menu, and asking for both would silently get one.
 */
export interface ImageRequest {
  kind: "image";
  version: number;
  prompt: string;
  archive: boolean;
  /** Binds the turn to a named thread; absent means the unnamed default. */
  session?: string;
  /** Absent opens a new thread; `true` continues the session's thread; a string continues that conversation. */
  follow?: true | string;
  timeoutMs?: number;
}

/**
 * Frozen, and the freeze is the point: see `versionExemptKinds`. Neither may gain a field whose absence
 * is not the safe reading; `stop`'s `force` is the one exception, and an older daemon ignoring it stops
 * anyway, which is what it asks for.
 */
export interface StatusRequest {
  kind: "status";
  version: number;
}

export interface StopRequest {
  kind: "stop";
  version: number;
  /** Stops even while a turn runs; without it a running job refuses the stop. */
  force?: true;
}

export interface ListRequest {
  kind: "list";
  version: number;
  limit: number;
  offset: number;
}

export interface ReadRequest {
  kind: "read";
  version: number;
  conversation: string;
}

export interface SessionsRequest {
  kind: "sessions";
  version: number;
}

/** Queues one turn as a job and replies at once with its id; see docs/decisions/021_assistant_prompt_jobs.md. */
export interface SubmitRequest {
  kind: "submit";
  version: number;
  job: PromptRequest | ImageRequest;
}

export interface JobRequest {
  kind: "job";
  version: number;
  id: string;
  /** Carries an image job's bytes, base64-encoded, as `imageData`. */
  image?: true;
}

export interface JobsRequest {
  kind: "jobs";
  version: number;
  limit: number;
}

export interface CancelRequest {
  kind: "cancel";
  version: number;
  id: string;
}

export type ChatGptRequest =
  | PromptRequest
  | ImageRequest
  | StatusRequest
  | StopRequest
  | ListRequest
  | ReadRequest
  | SessionsRequest
  | SubmitRequest
  | JobRequest
  | JobsRequest
  | CancelRequest;

/** A turn as its job stores it: each attached file reduced to its name. */
export type StoredJobRequest =
  (Omit<PromptRequest, "version" | "files"> & { files?: string[] }) | Omit<ImageRequest, "version">;

/** An image reply as its job stores it: the bytes in a file beside the record rather than inline. */
export type StoredImageReply = Omit<ImageReply, "data"> & { path: string };

export type ChatGptJob = JobRecord<StoredJobRequest, PromptReply | StoredImageReply>;

export interface PromptReply {
  kind: "prompt";
  answer: string;
  citations: readonly ChatGptCitation[];
  /** The images the answer showed; absent when the stored job did not record them. */
  images?: readonly ChatGptImage[];
  prompt: string;
  conversationId?: string;
  searchRequested: boolean;
  archived: boolean;
  /** Whether this turn landed in an existing conversation rather than opening a new one. */
  continued: boolean;
  /** The session this turn is now bound to, so a caller can name it again without tracking the id. */
  session: string;
  /** The names of the files the outgoing message carried, in the order they were attached. */
  files: readonly string[];
  elapsedMs: number;
}

/** One extra image the same turn produced, named rather than written; see decision 015's non-goals. */
export interface ImageReplyExtra {
  fileId: string;
  fileName: string;
  bytes: number;
}

export interface ImageReply {
  kind: "image";
  /**
   * The image itself, base64-encoded.
   *
   * Base64 because `page.evaluate` returns JSON and the frame is JSON too, and carried over the socket
   * rather than written by the daemon because the daemon runs detached from a working directory that is
   * not the caller's — a relative `--out` resolved there would land somewhere the user did not name.
   * Never rendered: the adapter writes it and reports only the path.
   */
  data: string;
  fileId: string;
  fileName: string;
  mimeType: string;
  /** The size the library endpoint reported, which the written file's length must equal. */
  bytes: number;
  width?: number;
  height?: number;
  prompt: string;
  conversationId?: string;
  additional: readonly ImageReplyExtra[];
  archived: boolean;
  continued: boolean;
  elapsedMs: number;
}

export interface StatusReply {
  kind: "status";
  /**
   * Whether the daemon still owns a browser window.
   *
   * Reported separately from `signedIn` because a daemon that lost its window can only answer
   * `signedIn: false`, which is indistinguishable from a live window on a signed-out profile and points
   * a reader at a sign-in instead of a restart.
   */
  browserOpen: boolean;
  signedIn: boolean;
  /**
   * Whether the window is parked on Cloudflare's interstitial, so a `signedIn: false` caused by it is
   * not answered with a sign-in. Optional: a daemon that omits the field reads as no
   * challenge seen.
   */
  challenged?: boolean;
  busy: boolean;
  pid: number;
  uptimeMs: number;
  /** Jobs waiting behind the running one; absent from a daemon that does not report them. */
  queued?: number;
  /** The running job's id. */
  job?: string;
}

export interface StopReply {
  kind: "stop";
}

export interface ErrorReply {
  kind: "error";
  message: string;
  /** The typed failure, where the daemon raised one; absent reads as an upstream failure. */
  code?: MiniEdithErrorCode;
}

export interface ListReply {
  kind: "list";
  conversations: readonly ChatGptConversationSummary[];
}

export interface ReadReply {
  kind: "read";
  conversation: string;
  title: string;
  turns: readonly ChatGptTranscriptTurn[];
}

/** One binding, name to conversation. `title` is filled in when the conversation could be named. */
export interface ChatGptSessionBinding {
  session: string;
  conversation: string;
  title?: string;
}

export interface SessionsReply {
  kind: "sessions";
  sessions: readonly ChatGptSessionBinding[];
}

export interface SubmittedReply {
  kind: "submitted";
  job: JobSummary;
}

export interface JobReply {
  kind: "job";
  job: ChatGptJob;
  /** An image job's bytes, base64-encoded, when the request asked for them. */
  imageData?: string;
}

export interface JobsReply {
  kind: "jobs";
  jobs: readonly JobSummary[];
}

export type ChatGptReply =
  | PromptReply
  | ImageReply
  | StatusReply
  | StopReply
  | ErrorReply
  | ListReply
  | ReadReply
  | SessionsReply
  | SubmittedReply
  | JobReply
  | JobsReply;

export function encodeFrame(value: ChatGptRequest | ChatGptReply): string {
  return `${JSON.stringify(value)}\n`;
}

/**
 * Splits whatever has arrived into whole frames and whatever is still partial.
 *
 * A streamed answer can exceed one socket read, so the caller must keep the remainder rather than
 * assuming a read boundary is a frame boundary.
 */
export function decodeFrames(buffer: string): { frames: unknown[]; rest: string } {
  const parts = buffer.split("\n");
  const rest = parts.pop() ?? "";
  const frames: unknown[] = [];
  for (const part of parts) {
    if (part.trim() === "") continue;
    frames.push(JSON.parse(part));
  }
  return { frames, rest };
}

const requestKinds = new Set<string>([
  "prompt",
  "image",
  "status",
  "stop",
  "list",
  "read",
  "sessions",
  "submit",
  "job",
  "jobs",
  "cancel",
]);

/**
 * The two frames every daemon answers whatever version it speaks.
 *
 * These are the requests a reader reaches for *because* something is wrong, and gating them on the
 * version would leave a mismatched daemon both undiagnosable and unstoppable: the refusal below names
 * `mini-edith chatgpt stop` as the cure, and `stop` would be refused by the same check that prints it. Each
 * carries `kind` and `version` and nothing else, so neither has a field whose meaning a release could
 * change — which is what makes answering them across versions safe, and why neither may ever grow one.
 */
const versionExemptKinds = new Set<string>(["status", "stop"]);

/**
 * Checks a session name and returns it, or the default when none was named.
 *
 * Exported because the CLI adapter validates before it opens a socket and the daemon validates before it
 * touches the store, and a name the two disagreed about would bind under one spelling and resolve under
 * another.
 */
export function parseSessionName(value: unknown): string {
  if (value === undefined) return defaultSessionName;
  if (typeof value !== "string" || !sessionNamePattern.test(value)) {
    throw new Error(
      `Invalid ChatGPT session name: ${JSON.stringify(value)}. ` +
        `Use lowercase letters, digits, and ".", "_" or "-", up to 64 characters.`,
    );
  }
  return value;
}

/** The decoded size of a base64 string, without decoding it. */
export function base64Bytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.floor((data.length * 3) / 4) - padding;
}

const megabytes = (bytes: number): number => bytes / (1024 * 1024);

/**
 * Checks a prompt's attachments against the limits and returns them.
 *
 * Run by the daemon on every frame, not only by the CLI adapter, because the
 * socket takes any frame its owner sends and a name carrying a path separator would otherwise reach the file chooser.
 */
export function parseFiles(value: unknown): readonly ChatGptFilePayload[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("Malformed ChatGPT request: files must be an array.");
  if (value.length > maxFiles) throw new Error(`At most ${maxFiles} files can be attached to one prompt.`);
  const names = new Set<string>();
  let total = 0;
  for (const entry of value as unknown[]) {
    const file = entry as Partial<Record<keyof ChatGptFilePayload, unknown>> | null;
    if (typeof file !== "object" || file === null || typeof file.name !== "string" || typeof file.data !== "string") {
      throw new Error("Malformed ChatGPT request: each file needs a name and base64 data.");
    }
    const name = file.name;
    if (name.trim() === "" || name.includes("/") || name.includes("\\") || name === "." || name === "..") {
      throw new Error(`Invalid file name: ${JSON.stringify(name)}`);
    }
    if (names.has(name)) throw new Error(`Two attached files are named ${name}; rename one.`);
    names.add(name);
    if (file.mimeType !== undefined && typeof file.mimeType !== "string") {
      throw new Error(`Invalid MIME type for ${name}`);
    }
    const bytes = base64Bytes(file.data);
    if (bytes <= 0) throw new Error(`File ${name} is empty.`);
    if (bytes > maxFileBytes) throw new Error(`File ${name} is larger than ${megabytes(maxFileBytes)} MB.`);
    total += bytes;
  }
  if (total > maxTotalFileBytes) {
    throw new Error(`Attached files are larger than ${megabytes(maxTotalFileBytes)} MB together.`);
  }
  return value as ChatGptFilePayload[];
}

export function parseRequest(value: unknown): ChatGptRequest {
  if (typeof value !== "object" || value === null) throw new Error("Malformed ChatGPT request.");
  const request = value as Partial<ChatGptRequest> & Record<string, unknown>;
  const kind = typeof request.kind === "string" ? request.kind : "";
  // Still checked before `kind` is accepted, so a client from a later release is told to restart the
  // daemon rather than having a field it has never heard of silently ignored and answering in the
  // wrong thread. The two control frames are exempt, so the restart it prescribes can be carried out.
  if (!versionExemptKinds.has(kind) && request.version !== protocolVersion) {
    // Worded from the daemon's side, because this only ever crosses the socket as an error reply and
    // is only ever read by the client that sent the frame.
    throw new Error(
      `The running ChatGPT daemon speaks protocol ${protocolVersion} but this mini-edith speaks ${String(request.version)}. ` +
        `Restart it: mini-edith chatgpt stop && mini-edith chatgpt serve`,
    );
  }
  if (!requestKinds.has(kind)) {
    throw new Error(`Unknown ChatGPT request: ${String(request.kind)}`);
  }
  if (request.kind === "submit") {
    const job = request.job as unknown;
    const inner = typeof job === "object" && job !== null ? (job as Record<string, unknown>) : undefined;
    if (inner?.kind !== "prompt" && inner?.kind !== "image") {
      throw new Error("Malformed ChatGPT request: submit requires a prompt or image job.");
    }
    return {
      kind: "submit",
      version: protocolVersion,
      job: parseRequest({ ...inner, version: protocolVersion }) as PromptRequest | ImageRequest,
    };
  }
  if (request.kind === "job" || request.kind === "cancel") {
    const id = parseJobId(request.id);
    if (request.kind === "cancel") return { kind: "cancel", version: protocolVersion, id };
    return { kind: "job", version: protocolVersion, id, ...(request.image === true ? { image: true } : {}) };
  }
  if (request.kind === "jobs") {
    return {
      kind: "jobs",
      version: protocolVersion,
      limit: parseJobLimit(request.limit),
    };
  }
  if (request.kind === "prompt" || request.kind === "image") {
    const follow: unknown = request.follow;
    if (follow !== undefined && follow !== true && (typeof follow !== "string" || follow.length === 0)) {
      throw new Error("Malformed ChatGPT request: follow must be true or a non-empty conversation id.");
    }
    // Validated here rather than only in the adapter, because a malformed name must never reach the
    // store: the map is keyed by this string and a stray one would be a binding nobody can name again.
    parseSessionName(request.session);
  }
  if (request.kind === "prompt" && request.fresh !== undefined && request.fresh !== true) {
    throw new Error("Malformed ChatGPT request: fresh must be true or absent.");
  }
  if (request.kind === "prompt") parseFiles(request.files);
  // An image turn spends about forty seconds of generation, so an empty prompt is refused here rather
  // than becoming a submitted composer with nothing in it.
  if (request.kind === "prompt" && (typeof request.prompt !== "string" || request.prompt.trim().length === 0)) {
    throw new Error("Malformed ChatGPT request: prompt requires the prompt text.");
  }
  if (request.kind === "image" && (typeof request.prompt !== "string" || request.prompt.trim().length === 0)) {
    throw new Error("Malformed ChatGPT request: image requires the prompt text.");
  }
  if (request.kind === "read" && (typeof request.conversation !== "string" || request.conversation.length === 0)) {
    throw new Error("Malformed ChatGPT request: read requires a conversation id.");
  }
  if (request.kind === "list") {
    for (const field of ["limit", "offset"] as const) {
      const bound = request[field];
      if (typeof bound !== "number" || !Number.isInteger(bound) || bound < 0) {
        throw new Error(`Malformed ChatGPT request: ${field} must be a non-negative integer.`);
      }
    }
  }
  return request as ChatGptRequest;
}
