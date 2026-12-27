import { connect, type Socket } from "node:net";
import { MiniEdithError } from "@/core/errors.ts";
import { maybeSentWarning, type JobSummary } from "@/services/assistant/jobs.ts";
import { waitForJob, type WaitForJobOptions } from "@/services/assistant/wait.ts";
import {
  decodeFrames,
  encodeFrame,
  protocolVersion,
  type ChatGptJob,
  type ChatGptReply,
  type ChatGptRequest,
  type ImageRequest,
  type JobReply,
  type PromptReply,
  type PromptRequest,
  type StoredImageReply,
  type StoredJobRequest,
} from "./protocol.ts";

/** Extra time allowed beyond the daemon's own turn budget, so the daemon's error wins the race. */
const clientGraceMs = 30_000;

/** How long a request that answers from daemon state, rather than from a model turn, may take. */
const stateReplyMs = 10_000;

/**
 * Whether the request drives a ChatGPT turn, and so waits on the model rather than on the daemon.
 *
 * Only these two carry their own budget; everything else answers from daemon state. An image turn runs
 * for tens of seconds, so leaving it on the state budget below fails every image at ten seconds while
 * the daemon is still working.
 */
function isTurn(request: ChatGptRequest): request is PromptRequest | ImageRequest {
  return request.kind === "prompt" || request.kind === "image";
}

/** The client's overall wait, so the branch that picks it can be pinned without waiting it out. */
export function replyBudgetMs(request: ChatGptRequest, override?: number): number {
  if (override !== undefined) return override;
  return isTurn(request) ? (request.timeoutMs ?? 300_000) + clientGraceMs : stateReplyMs;
}

export interface ChatGptClientOptions {
  socketPath: string;
  /** Overall budget. Defaults to the request's own timeout plus a grace period. */
  timeoutMs?: number;
  connect?: (path: string) => Socket;
}

/**
 * Sends one request to the daemon and returns its single reply.
 *
 * A thin client by design: it never touches Playwright or the browser profile, which is what allows
 * `mini-edith chatgpt prompt` to run while the daemon holds the profile lock.
 */
export function requestChatGpt(request: ChatGptRequest, options: ChatGptClientOptions): Promise<ChatGptReply> {
  const budget = replyBudgetMs(request, options.timeoutMs);
  const unsure = isTurn(request) || request.kind === "submit" ? ` ${maybeSentWarning("chatgpt")}` : "";
  const open = options.connect ?? ((path: string) => connect(path));
  return new Promise<ChatGptReply>((resolve, reject) => {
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
          reject(new Error(`The ChatGPT daemon did not reply within ${Math.round(budget / 1000)}s.${unsure}`)),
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
      if (first !== undefined) finish(() => resolve(first as ChatGptReply));
    });
    socket.on("error", (error: NodeJS.ErrnoException) => finish(() => reject(unreachable(error, unsure))));
    socket.on("close", () =>
      finish(() => reject(new Error(`The ChatGPT daemon closed the connection before replying.${unsure}`))),
    );
  });
}

/**
 * Sends one request and returns the reply of the expected kind, rethrowing an error reply as the typed
 * failure the daemon raised.
 */
export async function callChatGpt<K extends ChatGptReply["kind"]>(
  request: ChatGptRequest,
  kind: K,
  options: ChatGptClientOptions,
): Promise<Extract<ChatGptReply, { kind: K }>> {
  const reply = await requestChatGpt(request, options);
  if (reply.kind === "error") {
    throw new MiniEdithError(reply.code ?? "UPSTREAM_ERROR", reply.message, { area: "chatgpt" });
  }
  if (reply.kind !== kind) throw new Error(`The ChatGPT daemon replied ${reply.kind} to ${request.kind}`);
  return reply as Extract<ChatGptReply, { kind: K }>;
}

/** Submits a prompt or image turn as a job; the daemon replies as soon as the job is recorded. */
export async function submitChatGptJob(
  job: PromptRequest | ImageRequest,
  options: ChatGptClientOptions,
): Promise<JobSummary> {
  return (await callChatGpt({ kind: "submit", version: protocolVersion, job }, "submitted", options)).job;
}

/** Reads a job; `image` also returns an image job's bytes, base64-encoded. */
export async function readChatGptJob(
  id: string,
  options: ChatGptClientOptions & { image?: boolean },
): Promise<JobReply> {
  const request: ChatGptRequest = {
    kind: "job",
    version: protocolVersion,

    id,
    ...(options.image ? { image: true as const } : {}),
  };
  return callChatGpt(request, "job", options);
}

export async function listChatGptJobs(limit: number, options: ChatGptClientOptions): Promise<readonly JobSummary[]> {
  return (await callChatGpt({ kind: "jobs", version: protocolVersion, limit }, "jobs", options)).jobs;
}

export async function cancelChatGptJob(id: string, options: ChatGptClientOptions): Promise<ChatGptJob> {
  return (await callChatGpt({ kind: "cancel", version: protocolVersion, id }, "job", options)).job;
}

export interface ChatGptWaitOptions extends Omit<
  WaitForJobOptions<StoredJobRequest, PromptReply | StoredImageReply>,
  "area" | "id" | "read"
> {
  client: ChatGptClientOptions;
}

/** Polls a job until it finishes; a timeout throws `JobWaitTimeout` and leaves the job running. */
export function waitForChatGptJob(id: string, options: ChatGptWaitOptions): Promise<ChatGptJob> {
  const { client, ...wait } = options;
  return waitForJob({
    ...wait,
    area: "chatgpt",
    id,
    read: async () => (await readChatGptJob(id, client)).job,
  });
}

/** Turns the two ways a missing daemon shows up into the one instruction that fixes both. */
function unreachable(error: NodeJS.ErrnoException, unsure: string): Error {
  if (error.code === "ENOENT" || error.code === "ECONNREFUSED") {
    return new MiniEdithError(
      "CHATGPT_NOT_RUNNING",
      "The ChatGPT daemon is not running. Start it in another terminal with: mini-edith chatgpt serve",
      { area: "chatgpt", cause: error },
    );
  }
  return unsure === "" ? error : new Error(`${error.message}.${unsure}`, { cause: error });
}
