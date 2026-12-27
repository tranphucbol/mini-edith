import type { ErrorReply } from "@/services/assistant/frames.ts";
import type { JobRecord, JobSummary } from "@/services/assistant/jobs.ts";
import {
  parseAssistantRequest,
  type AssistantRequest,
  type PlainRequest,
  type PromptRequest,
  type StoredPromptRequest,
} from "@/services/assistant/requests.ts";
import type { StatusReply } from "@/services/assistant/server.ts";
import type { NumberedSource } from "@/services/assistant/sources.ts";
import type { PerplexityModel, PerplexityUsage } from "./models.ts";
import type { PerplexityConversationSummary, PerplexityTurn } from "./thread.ts";

/**
 * The wire format between `mini-edith perplexity` commands and the `mini-edith perplexity serve` daemon, on the shared
 * assistant server with its own socket and version. See docs/decisions/027_perplexity_prompting.md.
 */

/** Bumped when a field changes meaning, so a stale client is told to restart rather than misread a reply. */
export const perplexityProtocolVersion = 1;

/** The longest text one paste keeps as text; Perplexity's page turns a longer one into an attached file. */
export const maxPromptLength = 40_000;

/** The name of Perplexity's own choice of model, which every account has. */
export const defaultModelName = "best";

const modelPattern = /^[\p{L}\p{N}][\p{L}\p{N}.-]{0,63}$/u;

/** A name `mini-edith perplexity models` lists, or `undefined` for the account's current choice. */
export function parsePerplexityModel(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && modelPattern.test(value.trim().toLowerCase())) return value.trim().toLowerCase();
  throw new Error(
    `Invalid Perplexity model: ${JSON.stringify(value)}. Use a name mini-edith perplexity models lists, such as best.`,
  );
}

/** The last part of a conversation's `/session/<id>` or `/search/<id>` address, or that whole address. */
export function parseConversationId(value: unknown): string {
  if (typeof value === "string") {
    const match = /^(?:https:\/\/www\.perplexity\.ai\/(?:session|search)\/)?([A-Za-z0-9][\w.~-]{7,255})$/.exec(
      value.trim(),
    );
    if (match?.[1]) return match[1];
  }
  throw new Error(
    `Invalid Perplexity conversation id: ${JSON.stringify(value)}. Expected the id mini-edith perplexity list shows.`,
  );
}

const plainKinds = ["models", "usage", "sessions"] as const;

export type PerplexityReadRequest = Extract<
  PerplexityRequest,
  PlainRequest<(typeof plainKinds)[number]> | { kind: "list" | "read" }
>;
export type PerplexityRequest = AssistantRequest<(typeof plainKinds)[number]>;
export type PerplexityJob = JobRecord<StoredPromptRequest, PromptReply>;

export interface PromptReply {
  kind: "prompt";
  answer: string;
  /** Every page the answer names; `[n]` in the answer is the source with that number. */
  sources: readonly NumberedSource[];
  prompt: string;
  /** The name of the model Perplexity recorded for the turn, as `mini-edith perplexity models` lists it. */
  model: string;
  label: string;
  /** `pro` or `basic`: Perplexity falls back to basic search without a word once the allowance is used up. */
  mode: string;
  conversation: string;
  /** Whether this turn landed in an existing conversation rather than opening a new one. */
  continued: boolean;
  session: string;
  files: readonly string[];
  searchRequired: boolean;
  elapsedMs: number;
}

export interface ModelsReply {
  kind: "models";
  models: readonly PerplexityModel[];
}

export interface UsageReply {
  kind: "usage";
  plan: string;
  usage: readonly PerplexityUsage[];
}

export interface ListReply {
  kind: "list";
  conversations: readonly PerplexityConversationSummary[];
  /** Whether mini-edith stopped reading before it had as many as asked for; there may be more. */
  truncated: boolean;
}

export interface ReadReply {
  kind: "read";
  conversation: string;
  title?: string;
  turns: readonly PerplexityTurn[];
}

export interface PerplexitySessionBinding {
  session: string;
  conversation: string;
  title?: string;
}

export interface SessionsReply {
  kind: "sessions";
  sessions: readonly PerplexitySessionBinding[];
}

export type PerplexityReply =
  | PromptReply
  | StatusReply
  | { kind: "stop" }
  | ErrorReply
  | ModelsReply
  | UsageReply
  | ListReply
  | ReadReply
  | SessionsReply
  | { kind: "submitted"; job: JobSummary }
  | { kind: "job"; job: PerplexityJob }
  | { kind: "jobs"; jobs: readonly JobSummary[] };

export function parseRequest(frame: unknown): PerplexityRequest {
  const request = parseAssistantRequest(frame, {
    area: "perplexity",
    version: perplexityProtocolVersion,
    plain: plainKinds,
    model: parsePerplexityModel,
    conversation: parseConversationId,
  });
  if (request.kind === "prompt") requirePromptLength(request);
  if (request.kind === "submit") requirePromptLength(request.job);
  return request;
}

/** Refuses a prompt Perplexity's page would turn into a file, before anything reaches the page. */
function requirePromptLength({ prompt }: PromptRequest): void {
  if (prompt.length <= maxPromptLength) return;
  throw new Error(
    `The prompt has ${prompt.length} characters; Perplexity takes at most ${maxPromptLength} as text. ` +
      "Nothing was sent. Shorten it, or attach the text with --file.",
  );
}
