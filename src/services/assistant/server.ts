import { chmod, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import type { Logger } from "@/core/debug.ts";
import { MiniEdithError } from "@/core/errors.ts";
import type { ServedArea } from "./client.ts";
import { decodeFrames, encodeFrame, parseNamedSession, type ErrorReply, type PromptFields } from "./frames.ts";
import {
  areaTitles,
  AssistantJobs,
  jobFailure,
  memoryJobStore,
  type JobProgress,
  type JobRecordStore,
} from "./jobs.ts";
import type { NamedSessionStore } from "./session-store.ts";

/**
 * The daemon side the Gemini and Perplexity assistants share: the owner-only socket, the turn queue, jobs,
 * status, and stop, and the named sessions. What an area does with a prompt or a read is its own.
 */

/** Owner-only, because a reachable socket is a reachable signed-in account. */
export const socketMode = 0o600;

const socketErrors = { gemini: "gemini.socket error", perplexity: "perplexity.socket error" } as const;
const unwritableSessions = {
  gemini: "gemini.sessions file could not be written",
  perplexity: "perplexity.sessions file could not be written",
} as const;

/** The requests every daemon answers the same way. */
export type ControlRequest<Prompt> =
  | { kind: "status" }
  | { kind: "stop"; force?: true }
  | { kind: "submit"; job: Prompt }
  | { kind: "job" | "cancel"; id: string }
  | { kind: "jobs"; limit: number }
  | (Prompt & { kind: "prompt" });

/** The window's state, asked for on every status. */
export interface HeldSession {
  started(): Promise<boolean>;
  signedIn(): Promise<boolean>;
  /** Whether a bot check, not a missing session, stands where the app should be. */
  challenged(): Promise<boolean>;
  /** Whether the browser runs without a window; absent where it always has one. */
  headless?(): boolean;
}

export interface StatusReply {
  kind: "status";
  browserOpen: boolean;
  signedIn: boolean;
  /** A bot check holds the window; waiting clears it, signing in again does not. */
  challenged: boolean;
  /** Whether the open browser runs without a window; absent where it always has one. */
  headless?: boolean;
  busy: boolean;
  pid: number;
  uptimeMs: number;
  /** Jobs waiting behind the running one; absent from a daemon that does not report them. */
  queued?: number;
  /** The running job's id. */
  job?: string;
}

export interface AssistantServerOptions<Prompt, Request extends { kind: string }, PromptReply> {
  area: ServedArea;
  socketPath: string;
  session: HeldSession;
  logger?: Logger;
  sessions?: Pick<NamedSessionStore, "load" | "save">;
  /** Where jobs persist; absent keeps them for the daemon's lifetime only. */
  jobs?: JobRecordStore;
  setMode?: (path: string, mode: number) => Promise<void>;
  parse: (frame: unknown) => ControlRequest<Prompt> | Request;
  /** One turn; its reply is what the job stores. */
  answer: (request: Prompt, progress: JobProgress) => Promise<PromptReply>;
  /** Every request that is not a control request. */
  handle: (request: Request) => Promise<object>;
  /** Whether such a request drives the page as a turn does, and so waits behind one. */
  queued: (request: Request) => boolean;
}

export class AssistantServer<
  Prompt extends PromptFields & { kind: "prompt"; version: number },
  Request extends { kind: string },
  PromptReply extends { kind: "prompt"; conversation: string },
> {
  private server: Server | undefined;
  private readonly clients = new Set<Socket>();
  private readonly startedAt = Date.now();
  private queue: Promise<unknown> = Promise.resolve();
  private busy = false;
  private resolveStopped: (() => void) | undefined;
  private readonly stoppedPromise: Promise<void>;
  private readonly jobs: AssistantJobs<Prompt, object, PromptReply>;
  private bindings = new Map<string, string>();

  constructor(private readonly options: AssistantServerOptions<Prompt, Request, PromptReply>) {
    this.stoppedPromise = new Promise((resolve) => {
      this.resolveStopped = resolve;
    });
    this.jobs = new AssistantJobs({
      area: options.area,
      store: options.jobs ?? memoryJobStore(),
      enqueue: (task) => this.enqueue(task),
      run: async (request, progress) => {
        this.busy = true;
        try {
          return await options.answer(request, progress);
        } finally {
          this.busy = false;
        }
      },
      describe: (request) => {
        const { kind: _kind, version: _version, files, ...rest } = request;
        return {
          kind: "prompt",
          session: this.sessionOf(request),
          ...(typeof request.follow === "string" ? { conversation: request.follow } : {}),
          request: { ...rest, files: files.map((file) => file.name) },
        };
      },
      conversationOf: (reply) => reply.conversation,
    });
  }

  async listen(): Promise<void> {
    this.bindings = (await this.options.sessions?.load()) ?? new Map<string, string>();
    await this.jobs.start();
    const server = createServer((socket) => this.accept(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException): void => {
        if (error.code !== "EADDRINUSE") {
          reject(error);
          return;
        }
        void unlink(this.options.socketPath)
          .catch(() => undefined)
          .then(() => {
            server.listen(this.options.socketPath, resolve);
          });
      };
      server.once("error", onError);
      server.listen(this.options.socketPath, () => {
        server.off("error", onError);
        server.on("error", (error) =>
          this.options.logger?.log({
            level: "warn",
            message: socketErrors[this.options.area],
            fields: { error: String(error) },
          }),
        );
        resolve();
      });
    });
    await (this.options.setMode ?? chmod)(this.options.socketPath, socketMode);
  }

  stopped(): Promise<void> {
    return this.stoppedPromise;
  }

  stop(): void {
    this.resolveStopped?.();
    this.resolveStopped = undefined;
  }

  async close(): Promise<void> {
    this.jobs.close();
    for (const client of this.clients) client.destroy();
    this.clients.clear();
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await unlink(this.options.socketPath).catch(() => undefined);
    this.stop();
  }

  /** Every named session and the conversation it last answered in. */
  sessions(): { session: string; conversation: string }[] {
    return [...this.bindings].map(([session, conversation]) => ({ session, conversation }));
  }

  sessionOf(request: Pick<PromptFields, "session">): string {
    return parseNamedSession(request.session, areaTitles[this.options.area]);
  }

  /** As in ChatGPT's daemon: `--session` alone continues its binding; the unnamed default starts fresh. */
  followTarget(request: PromptFields): string | undefined {
    if (request.fresh) return undefined;
    if (typeof request.follow === "string") return request.follow;
    const { area } = this.options;
    const session = this.sessionOf(request);
    const bound = this.bindings.get(session);
    if (request.follow === true) {
      if (bound === undefined) {
        throw new MiniEdithError(
          "PRECONDITION_FAILED",
          `There is no ${areaTitles[area]} conversation to continue in session "${session}" yet. ` +
            "Prompt once without --continue, or pass --continue=<id> to continue a specific one.",
          { area },
        );
      }
      return bound;
    }
    return request.session === undefined ? undefined : bound;
  }

  /** Runs `open`, naming the way out when the conversation a session is bound to is gone. */
  async openTarget(target: string | undefined, request: PromptFields, open: () => Promise<void>): Promise<void> {
    try {
      await open();
    } catch (error) {
      const { area } = this.options;
      const session = this.sessionOf(request);
      if (target !== undefined && target === this.bindings.get(session) && typeof request.follow !== "string") {
        throw new MiniEdithError(
          "PRECONDITION_FAILED",
          `${areaTitles[area]} session "${session}" is bound to conversation ${target}, which is no longer reachable. ` +
            `Rebind it: mini-edith ${area} prompt "<text>" --session ${session} --new`,
          { area, cause: error },
        );
      }
      throw error;
    }
  }

  async bind(session: string, conversation: string): Promise<void> {
    if (this.bindings.get(session) === conversation) return;
    this.bindings.set(session, conversation);
    try {
      await this.options.sessions?.save(this.bindings);
    } catch (error) {
      this.options.logger?.log({
        level: "warn",
        message: unwritableSessions[this.options.area],
        fields: { reason: message(error) },
      });
    }
  }

  private accept(socket: Socket): void {
    this.clients.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let decoded: { frames: unknown[]; rest: string };
      try {
        decoded = decodeFrames(buffer);
      } catch (error) {
        this.reply(socket, { kind: "error", message: `Malformed request: ${message(error)}` });
        socket.end();
        return;
      }
      buffer = decoded.rest;
      for (const frame of decoded.frames) void this.dispatch(socket, frame);
    });
    socket.on("error", () => this.clients.delete(socket));
    socket.on("close", () => this.clients.delete(socket));
  }

  private async dispatch(socket: Socket, frame: unknown): Promise<void> {
    let request: ControlRequest<Prompt> | Request;
    try {
      request = this.options.parse(frame);
    } catch (error) {
      this.reply(socket, errorReply(error, "INVALID_ARGUMENT"));
      return;
    }
    if (isControl<Prompt, Request>(request)) {
      // Job requests answer from the daemon's own records, at once, whatever the queue holds.
      const reply = await this.control(request).catch((error: unknown) => errorReply(error));
      this.reply(socket, reply);
      if (request.kind === "stop" && !("code" in reply)) {
        socket.end();
        this.stop();
      }
      return;
    }
    const other = request;
    const answer = async (): Promise<void> => {
      this.reply(socket, await this.options.handle(other).catch((error: unknown) => errorReply(error)));
    };
    await (this.options.queued(other) ? this.enqueue(answer) : answer());
  }

  private async control(request: ControlRequest<Prompt>): Promise<object> {
    switch (request.kind) {
      case "status":
        return this.status();
      case "stop":
        return this.requestStop(request.force === true);
      case "submit":
        return { kind: "submitted", job: await this.jobs.submit(request.job) };
      case "job":
        return { kind: "job", job: this.jobs.get(request.id) };
      case "cancel":
        return { kind: "job", job: await this.jobs.cancel(request.id) };
      case "jobs":
        return { kind: "jobs", jobs: this.jobs.list(request.limit) };
      case "prompt": {
        // `prompt` answers on the socket that asked: run it as a job anyway, and wait for it here.
        const { id } = await this.jobs.submit(request);
        const job = await this.jobs.settled(id);
        return job.state === "done" && job.reply ? job.reply : errorReply(jobFailure(this.options.area, job.error));
      }
    }
  }

  private async status(): Promise<StatusReply> {
    const { session } = this.options;
    const browserOpen = await session.started().catch(() => false);
    const signedIn = browserOpen ? await session.signedIn().catch(() => false) : false;
    const challenged = browserOpen && !signedIn && (await session.challenged().catch(() => false));
    const running = this.jobs.running();
    return {
      kind: "status",
      browserOpen,
      signedIn,
      challenged,
      ...(browserOpen && session.headless ? { headless: session.headless() } : {}),
      busy: this.busy,
      pid: process.pid,
      uptimeMs: Date.now() - this.startedAt,
      queued: this.jobs.queued(),
      ...(running === undefined ? {} : { job: running }),
    };
  }

  private async requestStop(force: boolean): Promise<{ kind: "stop" }> {
    const running = this.jobs.running();
    if (running !== undefined && !force) {
      throw new MiniEdithError("BUSY", `a turn is running (job ${running}); stop again with --force`);
    }
    await this.jobs.cancelQueued();
    return { kind: "stop" };
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private reply(socket: Socket, reply: object): void {
    if (socket.destroyed) return;
    socket.write(encodeFrame(reply));
  }
}

const controlKinds: ReadonlySet<string> = new Set(["status", "stop", "submit", "job", "jobs", "cancel", "prompt"]);

function isControl<Prompt, Request extends { kind: string }>(
  request: ControlRequest<Prompt> | Request,
): request is ControlRequest<Prompt> {
  return controlKinds.has(request.kind);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorReply(error: unknown, fallback?: "INVALID_ARGUMENT"): ErrorReply {
  if (error instanceof MiniEdithError) return { kind: "error", message: error.message, code: error.code };
  return { kind: "error", message: message(error), ...(fallback ? { code: fallback } : {}) };
}
