import { connect, type Socket } from "node:net";
import { MiniEdithError } from "@/core/errors.ts";
import { maybeSentWarning, type JobSummary } from "@/services/assistant/jobs.ts";
import { waitForJob, type WaitForJobOptions } from "@/services/assistant/wait.ts";
import {
  decodeFrames,
  encodeFrame,
  errorReplyCode,
  geminiProtocolVersion,
  type GeminiJob,
  type GeminiReply,
  type GeminiRequest,
  type PromptReply,
  type PromptRequest,
  type StoredPromptRequest,
} from "./protocol.ts";

/** Extra time allowed beyond the daemon's own turn budget, so the daemon's error wins the race. */
const clientGraceMs = 30_000;
/** Read-backs, retries, and uploads after the answer finished, beyond the turn's own budget. */
const verifyGraceMs = 30_000;
/** How long a request that answers from daemon state or one in-page read may take. */
const stateReplyMs = 30_000;

export function replyBudgetMs(request: GeminiRequest, override?: number): number {
  if (override !== undefined) return override;
  return request.kind === "prompt" ? (request.timeoutMs ?? 300_000) + verifyGraceMs + clientGraceMs : stateReplyMs;
}

export interface GeminiClientOptions {
  socketPath: string;
  timeoutMs?: number;
  connect?: (path: string) => Socket;
}

/** Where a backgrounded Gemini daemon's own output goes, under the data root. */
export const geminiLogName = "gemini.log";

export const notRunningMessage = "mini-edith gemini serve is not running. Start it with: mini-edith gemini serve";

/**
 * Sends one request to the Gemini daemon and returns its single reply, without touching the profile.
 */
export function requestGemini(request: GeminiRequest, options: GeminiClientOptions): Promise<GeminiReply> {
  const budget = replyBudgetMs(request, options.timeoutMs);
  const unsure = request.kind === "prompt" || request.kind === "submit" ? ` ${maybeSentWarning("gemini")}` : "";
  const open = options.connect ?? ((path: string) => connect(path));
  return new Promise<GeminiReply>((resolve, reject) => {
    const socket = open(options.socketPath);
    let buffer = "";
    let settled = false;
    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      outcome();
    };
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(new Error(`The Gemini daemon did not reply within ${Math.round(budget / 1000)}s.${unsure}`)),
        ),
      budget,
    );
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(encodeFrame(request)));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let decoded: { frames: unknown[]; rest: string };
      try {
        decoded = decodeFrames(buffer);
      } catch (error) {
        finish(() => reject(new Error(`${error instanceof Error ? error.message : String(error)}.${unsure}`)));
        return;
      }
      buffer = decoded.rest;
      const first = decoded.frames[0];
      if (first !== undefined) finish(() => resolve(first as GeminiReply));
    });
    socket.on("error", (error: NodeJS.ErrnoException) => finish(() => reject(unreachable(error, unsure))));
    socket.on("close", () =>
      finish(() => reject(new Error(`The Gemini daemon closed the connection before replying.${unsure}`))),
    );
  });
}

/**
 * Sends one request and returns the reply of the expected kind, rethrowing an error reply as the typed
 * failure the daemon raised.
 */
export async function callGemini<K extends GeminiReply["kind"]>(
  request: GeminiRequest,
  kind: K,
  options: GeminiClientOptions,
): Promise<Extract<GeminiReply, { kind: K }>> {
  const reply = await requestGemini(request, options);
  if (reply.kind === "error") throw new MiniEdithError(errorReplyCode(reply), reply.message, { area: "gemini" });
  if (reply.kind !== kind) throw new Error(`The Gemini daemon replied ${reply.kind} to ${request.kind}`);
  return reply as Extract<GeminiReply, { kind: K }>;
}

/** Submits a prompt as a job; the daemon replies as soon as the job is recorded. */
export async function submitGeminiJob(job: PromptRequest, options: GeminiClientOptions): Promise<JobSummary> {
  const request: GeminiRequest = { kind: "submit", version: geminiProtocolVersion, job };
  return (await callGemini(request, "submitted", options)).job;
}

export async function readGeminiJob(id: string, options: GeminiClientOptions): Promise<GeminiJob> {
  return (await callGemini({ kind: "job", version: geminiProtocolVersion, id }, "job", options)).job;
}

export async function listGeminiJobs(limit: number, options: GeminiClientOptions): Promise<readonly JobSummary[]> {
  return (await callGemini({ kind: "jobs", version: geminiProtocolVersion, limit }, "jobs", options)).jobs;
}

export async function cancelGeminiJob(id: string, options: GeminiClientOptions): Promise<GeminiJob> {
  return (await callGemini({ kind: "cancel", version: geminiProtocolVersion, id }, "job", options)).job;
}

export interface GeminiWaitOptions extends Omit<
  WaitForJobOptions<StoredPromptRequest, PromptReply>,
  "area" | "id" | "read"
> {
  client: GeminiClientOptions;
}

/** Polls a job until it finishes; a timeout throws `JobWaitTimeout` and leaves the job running. */
export function waitForGeminiJob(id: string, options: GeminiWaitOptions): Promise<GeminiJob> {
  const { client, ...wait } = options;
  return waitForJob({
    ...wait,
    area: "gemini",
    id,
    read: () => readGeminiJob(id, client),
  });
}

/** A daemon that is not there received nothing; a connection that broke may have carried the request. */
function unreachable(error: NodeJS.ErrnoException, unsure: string): Error {
  if (error.code === "ENOENT" || error.code === "ECONNREFUSED") {
    return new MiniEdithError("GEMINI_NOT_RUNNING", notRunningMessage, { area: "gemini", cause: error });
  }
  return unsure === "" ? error : new Error(`${error.message}.${unsure}`, { cause: error });
}
