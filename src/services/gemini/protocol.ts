import type { MiniEdithErrorCode } from "@/core/errors.ts";
import { isMiniEdithErrorCode } from "@/core/errors.ts";
import type { GeminiConversationSummary, GeminiTranscriptTurn } from "./turn.ts";
import type { GeminiSource } from "./citations.ts";
import { sessionNamePattern } from "@/services/assistant/session-store.ts";
import { parseJobId, parseJobLimit, type JobRecord, type JobSummary } from "@/services/assistant/jobs.ts";

/**
 * The wire format between `mini-edith gemini` commands and the `mini-edith gemini serve` daemon.
 *
 * Newline-delimited JSON like ChatGPT's (decision 011), on its own socket and with its own version, so a
 * Gemini change never strands a ChatGPT daemon or the reverse. See docs/decisions/019_gemini_prompting.md.
 */

/** Bumped when a field changes meaning, so a stale client is told to restart rather than misread a reply. */
export const geminiProtocolVersion = 3;

export const defaultSessionName = "default";
export { sessionNamePattern };

/**
 * A model name as `mini-edith gemini models` lists it: a picker label without its version, such as `flash-lite`
 * or `hydrogen`. Names are not fixed here, because Google renames and adds modes; the browser matches a
 * name against the picker the account shows.
 */
export const geminiModelPattern = /^[\p{L}\p{N}][\p{L}\p{N}.-]{0,63}$/u;

/** At most this many files ride along with one prompt. */
export const maxFiles = 10;
/** Each attached file's decoded size limit. */
export const maxFileBytes = 20 * 1024 * 1024;
/** The decoded size limit of every file in one prompt together, which bounds one socket frame. */
export const maxTotalFileBytes = 50 * 1024 * 1024;

/** A model name, or `undefined` to keep the mode the account has selected. */
export function parseGeminiModel(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && geminiModelPattern.test(value.trim().toLowerCase())) {
    return value.trim().toLowerCase();
  }
  throw new Error(
    `Invalid Gemini model: ${JSON.stringify(value)}. Use a name mini-edith gemini models lists, such as flash-lite.`,
  );
}

/** One attached file as it crosses the socket: the bytes travel base64-encoded inside the frame. */
export interface GeminiFilePayload {
  name: string;
  mimeType?: string;
  /** The file's bytes, base64-encoded. */
  data: string;
}

export interface PromptRequest {
  kind: "prompt";
  version: number;
  prompt: string;
  /** The model name to select; absent keeps the account's current mode. */
  model?: string;
  files: readonly GeminiFilePayload[];
  /** Require the answer to be grounded in Google Search; Gemini has no control that forces a search. */
  search: boolean;
  /** `true` continues the session's conversation; a string continues that conversation. */
  follow?: true | string;
  session?: string;
  fresh?: true;
  timeoutMs?: number;
}

export interface StatusRequest {
  kind: "status";
  version: number;
}

export interface StopRequest {
  kind: "stop";
  version: number;
  /**
   * Stops even while a turn runs. The one field a version-exempt frame carries: a daemon that does not
   * know it stops anyway, which is what it asks for, and its absence is the safe reading.
   */
  force?: true;
}

export interface ModelsRequest {
  kind: "models";
  version: number;
}

export interface ListRequest {
  kind: "list";
  version: number;
  limit: number;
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

/** Queues one prompt as a job and replies at once with its id; see docs/decisions/021_assistant_prompt_jobs.md. */
export interface SubmitRequest {
  kind: "submit";
  version: number;
  job: PromptRequest;
}

export interface JobRequest {
  kind: "job";
  version: number;
  id: string;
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

export type GeminiRequest =
  | PromptRequest
  | StatusRequest
  | StopRequest
  | ModelsRequest
  | ListRequest
  | ReadRequest
  | SessionsRequest
  | SubmitRequest
  | JobRequest
  | JobsRequest
  | CancelRequest;

/** A prompt as its job stores it: each file reduced to its name. */
export type StoredPromptRequest = Omit<PromptRequest, "kind" | "version" | "files"> & { files: string[] };

export type GeminiJob = JobRecord<StoredPromptRequest, PromptReply>;

export interface PromptReply {
  kind: "prompt";
  answer: string;
  sources: readonly GeminiSource[];
  prompt: string;
  /** The name of the model the turn used, verified against the turn's recorded mode. */
  model: string;
  /** The mode picker's label for that model, such as `3.5 Flash-Lite`. */
  label?: string;
  /** The model name Gemini recorded for the answer, such as `gemini-3.8-flash`. */
  modelName?: string;
  conversation: string;
  /** Whether this turn landed in an existing conversation rather than opening a new one. */
  continued: boolean;
  session: string;
  /** The names of the files this turn attached, as Gemini recorded them. */
  files: readonly string[];
  searchRequired: boolean;
  elapsedMs: number;
}

export interface StatusReply {
  kind: "status";
  browserOpen: boolean;
  signedIn: boolean;
  /** Google's unusual-traffic page holds the window; waiting clears it, signing in again does not. */
  challenged: boolean;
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
  /** The typed failure the client rethrows; absent means an upstream failure. */
  code?: MiniEdithErrorCode;
}

export interface GeminiModelEntry {
  model: string;
  label: string;
  available: boolean;
  /** The mode a prompt without `--model` uses. */
  selected: boolean;
}

export interface ModelsReply {
  kind: "models";
  models: readonly GeminiModelEntry[];
}

export interface ListReply {
  kind: "list";
  conversations: readonly GeminiConversationSummary[];
}

export interface ReadReply {
  kind: "read";
  conversation: string;
  title?: string;
  turns: readonly GeminiTranscriptTurn[];
}

export interface GeminiSessionBinding {
  session: string;
  conversation: string;
  title?: string;
}

export interface SessionsReply {
  kind: "sessions";
  sessions: readonly GeminiSessionBinding[];
}

export interface SubmittedReply {
  kind: "submitted";
  job: JobSummary;
}

export interface JobReply {
  kind: "job";
  job: GeminiJob;
}

export interface JobsReply {
  kind: "jobs";
  jobs: readonly JobSummary[];
}

export type GeminiReply =
  | PromptReply
  | StatusReply
  | StopReply
  | ErrorReply
  | ModelsReply
  | ListReply
  | ReadReply
  | SessionsReply
  | SubmittedReply
  | JobReply
  | JobsReply;

export function encodeFrame(message: GeminiRequest | GeminiReply): string {
  return `${JSON.stringify(message)}\n`;
}

export function decodeFrames(buffer: string): { frames: unknown[]; rest: string } {
  const frames: unknown[] = [];
  let rest = buffer;
  for (let newline = rest.indexOf("\n"); newline !== -1; newline = rest.indexOf("\n")) {
    const line = rest.slice(0, newline).trim();
    rest = rest.slice(newline + 1);
    if (line === "") continue;
    frames.push(JSON.parse(line));
  }
  return { frames, rest };
}

/** Control kinds answered whatever version the caller speaks, so a stale daemon can still be stopped. */
const versionExemptKinds = new Set(["status", "stop"]);

export function parseSessionName(value: unknown): string {
  if (value === undefined) return defaultSessionName;
  if (typeof value === "string" && sessionNamePattern.test(value)) return value;
  throw new Error(
    `Invalid Gemini session name: ${JSON.stringify(value)}. Use 1-64 characters of a-z, 0-9, ".", "_", or "-", starting with a letter or digit.`,
  );
}

/** `c_<hex>` or the bare hex the web app shows in `/app/<hex>`, normalized to the `c_` form. */
export function parseConversationId(value: unknown): string {
  if (typeof value === "string") {
    const match = /^(?:c_)?([0-9a-f]{8,64})$/.exec(value.trim());
    if (match) return `c_${match[1]}`;
  }
  throw new Error(`Invalid Gemini conversation id: ${JSON.stringify(value)}. Expected c_<hex> or <hex>.`);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Decoded byte length of a base64 string, without decoding it. */
export function base64Bytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.floor((data.length * 3) / 4) - padding;
}

function parseFiles(value: unknown): GeminiFilePayload[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("files must be an array");
  if (value.length > maxFiles) throw new Error(`At most ${maxFiles} files can be attached to one prompt`);
  let total = 0;
  return value.map((entry: unknown) => {
    const file = asRecord(entry);
    if (!file || typeof file.name !== "string" || typeof file.data !== "string") {
      throw new Error("Each file needs a name and base64 data");
    }
    if (file.name.trim() === "" || /[/\\]/.test(file.name)) {
      throw new Error(`Invalid file name: ${JSON.stringify(file.name)}`);
    }
    if (file.mimeType !== undefined && typeof file.mimeType !== "string") {
      throw new Error(`Invalid MIME type for ${file.name}`);
    }
    const bytes = base64Bytes(file.data);
    if (bytes === 0) throw new Error(`File ${file.name} is empty`);
    if (bytes > maxFileBytes) {
      throw new Error(`File ${file.name} is larger than ${maxFileBytes / 1024 / 1024} MB`);
    }
    total += bytes;
    if (total > maxTotalFileBytes) {
      throw new Error(`Attached files are larger than ${maxTotalFileBytes / 1024 / 1024} MB together`);
    }
    return {
      name: file.name,
      ...(file.mimeType === undefined ? {} : { mimeType: file.mimeType }),
      data: file.data,
    };
  });
}

function parseFollow(value: unknown): true | string | undefined {
  if (value === undefined || value === true) return value;
  if (typeof value === "string") return parseConversationId(value);
  throw new Error("follow must be true or a conversation id");
}

export function parseRequest(frame: unknown): GeminiRequest {
  const request = asRecord(frame);
  if (!request || typeof request.kind !== "string") throw new Error("Malformed Gemini request");
  if (!versionExemptKinds.has(request.kind) && request.version !== geminiProtocolVersion) {
    throw new Error(
      `The running Gemini daemon speaks protocol ${geminiProtocolVersion} but this mini-edith speaks ${String(request.version)}. Restart it: mini-edith gemini stop && mini-edith gemini serve`,
    );
  }
  const version = geminiProtocolVersion;
  switch (request.kind) {
    case "stop":
      return request.force === true ? { kind: "stop", version, force: true } : { kind: "stop", version };
    case "status":
    case "models":
    case "sessions":
      return { kind: request.kind, version };
    case "list": {
      const limit = request.limit;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new Error("limit must be an integer from 1 to 100");
      }
      return { kind: "list", version, limit };
    }
    case "read":
      return { kind: "read", version, conversation: parseConversationId(request.conversation) };
    case "submit": {
      const job = asRecord(request.job);
      if (!job || job.kind !== "prompt") throw new Error("submit requires a prompt job");
      return {
        kind: "submit",
        version,
        job: parsePrompt(job),
      };
    }
    case "job":
    case "cancel":
      return { kind: request.kind, version, id: parseJobId(request.id) };
    case "jobs":
      return { kind: "jobs", version, limit: parseJobLimit(request.limit) };
    case "prompt":
      return parsePrompt(request);
    default:
      throw new Error(`Unknown Gemini request kind: ${request.kind}`);
  }
}

function parsePrompt(request: Record<string, unknown>): PromptRequest {
  const version = geminiProtocolVersion;
  if (typeof request.prompt !== "string" || request.prompt.trim() === "") {
    throw new Error("prompt must be a non-empty string");
  }
  const follow = parseFollow(request.follow);
  if (request.fresh !== undefined && request.fresh !== true) throw new Error("fresh must be true");
  if (request.fresh === true && follow !== undefined) {
    throw new Error("--new and --continue cannot be combined");
  }
  const timeoutMs = request.timeoutMs;
  if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1)) {
    throw new Error("timeoutMs must be a positive integer");
  }
  const model = parseGeminiModel(request.model);
  return {
    kind: "prompt",
    version,
    prompt: request.prompt,
    ...(model === undefined ? {} : { model }),
    files: parseFiles(request.files),
    search: request.search === true,
    ...(follow === undefined ? {} : { follow }),
    ...(request.session === undefined ? {} : { session: parseSessionName(request.session) }),
    ...(request.fresh === true ? { fresh: true as const } : {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

/** Reads an error reply's code back into a typed one, defaulting to an upstream failure. */
export function errorReplyCode(reply: ErrorReply): MiniEdithErrorCode {
  return reply.code !== undefined && isMiniEdithErrorCode(reply.code) ? reply.code : "UPSTREAM_ERROR";
}
