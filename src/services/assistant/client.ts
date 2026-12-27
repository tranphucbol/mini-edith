import { connect, type Socket } from "node:net";
import { MiniEdithError } from "@/core/errors.ts";
import { decodeFrames, encodeFrame, errorReplyCode, type ErrorReply } from "./frames.ts";
import { areaTitles, maybeSentWarning, type JobRecord, type JobSummary } from "./jobs.ts";
import { waitForJob, type WaitForJobOptions } from "./wait.ts";

/** The client side of the Gemini and Perplexity daemons: one request per connection, one reply. */

/** The assistants served by `AssistantServer`; ChatGPT's daemon has its own client. */
export type ServedArea = "gemini" | "perplexity";

const notRunningCodes = { gemini: "GEMINI_NOT_RUNNING", perplexity: "PERPLEXITY_NOT_RUNNING" } as const;

/** Extra time allowed beyond the daemon's own turn budget, so the daemon's error wins the race. */
const clientGraceMs = 30_000;
/** Read-backs, retries, and uploads after the answer finished, beyond the turn's own budget. */
const verifyGraceMs = 30_000;
/** How long a request that answers from daemon state or one in-page read may take. */
const stateReplyMs = 30_000;

/** What the client needs to know of a request; each area's own type says the rest. */
interface AnyRequest {
  kind: string;
  version: number;
  timeoutMs?: number;
}

export function replyBudgetMs(request: AnyRequest, override?: number): number {
  if (override !== undefined) return override;
  return request.kind === "prompt" ? (request.timeoutMs ?? 300_000) + verifyGraceMs + clientGraceMs : stateReplyMs;
}

export interface AssistantClientOptions {
  socketPath: string;
  timeoutMs?: number;
  connect?: (path: string) => Socket;
}

export type AssistantWaitOptions<Request, Reply> = Omit<WaitForJobOptions<Request, Reply>, "area" | "id" | "read"> & {
  client: AssistantClientOptions;
};

export function notRunningMessage(area: ServedArea): string {
  return `mini-edith ${area} serve is not running. Start it with: mini-edith ${area} serve`;
}

/** Sends one request to the daemon and returns its single reply, without touching the profile. */
export function requestAssistant<Reply>(
  area: ServedArea,
  request: AnyRequest,
  options: AssistantClientOptions,
): Promise<Reply | ErrorReply> {
  const budget = replyBudgetMs(request, options.timeoutMs);
  const unsure = request.kind === "prompt" || request.kind === "submit" ? ` ${maybeSentWarning(area)}` : "";
  const daemon = `The ${areaTitles[area]} daemon`;
  const open = options.connect ?? ((path: string) => connect(path));
  return new Promise((resolve, reject) => {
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
      () => finish(() => reject(new Error(`${daemon} did not reply within ${Math.round(budget / 1000)}s.${unsure}`))),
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
      if (first !== undefined) finish(() => resolve(first as Reply | ErrorReply));
    });
    socket.on("error", (error: NodeJS.ErrnoException) => finish(() => reject(unreachable(area, error, unsure))));
    socket.on("close", () =>
      finish(() => reject(new Error(`${daemon} closed the connection before replying.${unsure}`))),
    );
  });
}

/**
 * Sends one request and returns the reply of the expected kind, rethrowing an error reply as the typed
 * failure the daemon raised.
 */
export async function callAssistant<Reply extends { kind: string }>(
  area: ServedArea,
  request: AnyRequest,
  kind: string,
  options: AssistantClientOptions,
): Promise<Reply> {
  const reply = await requestAssistant<{ kind: string }>(area, request, options);
  if (isErrorReply(reply)) throw new MiniEdithError(errorReplyCode(reply), reply.message, { area });
  if (reply.kind !== kind) {
    throw new Error(`The ${areaTitles[area]} daemon replied ${reply.kind} to ${request.kind}`);
  }
  return reply as Reply;
}

/** The job requests of one daemon, whose stored request and reply differ per area. */
export function assistantJobCalls<Prompt, Stored, PromptReply>(area: ServedArea, version: number) {
  type Job = JobRecord<Stored, PromptReply>;
  const call = async (request: AnyRequest & Record<string, unknown>, options: AssistantClientOptions): Promise<Job> =>
    (await callAssistant<{ kind: "job"; job: Job }>(area, request, "job", options)).job;
  const read = (id: string, options: AssistantClientOptions): Promise<Job> =>
    call({ kind: "job", version, id }, options);
  return {
    /** Submits a prompt as a job; the daemon replies as soon as the job is recorded. */
    submit: async (job: Prompt, options: AssistantClientOptions): Promise<JobSummary> => {
      const request = { kind: "submit", version, job };
      return (await callAssistant<{ kind: "submitted"; job: JobSummary }>(area, request, "submitted", options)).job;
    },
    read,
    list: async (limit: number, options: AssistantClientOptions): Promise<readonly JobSummary[]> => {
      const request = { kind: "jobs", version, limit };
      return (await callAssistant<{ kind: "jobs"; jobs: readonly JobSummary[] }>(area, request, "jobs", options)).jobs;
    },
    cancel: (id: string, options: AssistantClientOptions): Promise<Job> =>
      call({ kind: "cancel", version, id }, options),
    /** Polls a job until it finishes; a timeout throws `JobWaitTimeout` and leaves the job running. */
    wait: (id: string, options: AssistantWaitOptions<Stored, PromptReply>): Promise<Job> => {
      const { client, ...wait } = options;
      return waitForJob({
        ...wait,
        area,
        id,
        read: () => read(id, client),
      });
    },
  };
}

function isErrorReply(reply: { kind: string }): reply is ErrorReply {
  return reply.kind === "error";
}

/** A daemon that is not there received nothing; a connection that broke may have carried the request. */
function unreachable(area: ServedArea, error: NodeJS.ErrnoException, unsure: string): Error {
  if (error.code === "ENOENT" || error.code === "ECONNREFUSED") {
    return new MiniEdithError(notRunningCodes[area], notRunningMessage(area), { area, cause: error });
  }
  return unsure === "" ? error : new Error(`${error.message}.${unsure}`, { cause: error });
}
