import type { GeminiConversationSummary, GeminiTranscriptTurn } from "./turn.ts";
import type { GeminiSource } from "./citations.ts";
import { sessionNamePattern } from "@/services/assistant/session-store.ts";
import { parseNamedSession, type ErrorReply, type FilePayload } from "@/services/assistant/frames.ts";
import type { JobRecord, JobSummary } from "@/services/assistant/jobs.ts";
import {
  parseAssistantRequest,
  type AssistantRequest,
  type PlainRequest,
  type StoredPromptRequest,
} from "@/services/assistant/requests.ts";

/**
 * The wire format between `mini-edith gemini` commands and the `mini-edith gemini serve` daemon.
 *
 * Newline-delimited JSON like ChatGPT's (decision 011), on its own socket and with its own version, so a
 * Gemini change never strands a ChatGPT daemon or the reverse. See docs/decisions/019_gemini_prompting.md.
 */

/** Bumped when a field changes meaning, so a stale client is told to restart rather than misread a reply. */
export const geminiProtocolVersion = 3;

export {
  base64Bytes,
  decodeFrames,
  defaultSessionName,
  encodeFrame,
  errorReplyCode,
  maxFileBytes,
  maxFiles,
  maxTotalFileBytes,
  type ErrorReply,
} from "@/services/assistant/frames.ts";
export { sessionNamePattern };

/**
 * A model name as `mini-edith gemini models` lists it: a picker label without its version, such as `flash-lite`
 * or `hydrogen`. Names are not fixed here, because Google renames and adds modes; the browser matches a
 * name against the picker the account shows.
 */
export const geminiModelPattern = /^[\p{L}\p{N}][\p{L}\p{N}.-]{0,63}$/u;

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

export type GeminiFilePayload = FilePayload;

export type {
  JobRequest,
  JobsRequest,
  ListRequest,
  PromptRequest,
  ReadRequest,
  StatusRequest,
  StopRequest,
  StoredPromptRequest,
  SubmitRequest,
} from "@/services/assistant/requests.ts";

const plainKinds = ["models", "sessions"] as const;

export type ModelsRequest = PlainRequest<"models">;
export type SessionsRequest = PlainRequest<"sessions">;
export type GeminiRequest = AssistantRequest<(typeof plainKinds)[number]>;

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

export function parseSessionName(value: unknown): string {
  return parseNamedSession(value, "Gemini");
}

/** `c_<hex>` or the bare hex the web app shows in `/app/<hex>`, normalized to the `c_` form. */
export function parseConversationId(value: unknown): string {
  if (typeof value === "string") {
    const match = /^(?:c_)?([0-9a-f]{8,64})$/.exec(value.trim());
    if (match) return `c_${match[1]}`;
  }
  throw new Error(`Invalid Gemini conversation id: ${JSON.stringify(value)}. Expected c_<hex> or <hex>.`);
}

export function parseRequest(frame: unknown): GeminiRequest {
  return parseAssistantRequest(frame, {
    area: "gemini",
    version: geminiProtocolVersion,
    plain: plainKinds,
    model: parseGeminiModel,
    conversation: parseConversationId,
  });
}
