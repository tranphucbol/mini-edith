import { chmod, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { mayHaveBeenSent, modelNameFromLabel } from "@/browser/gemini.ts";
import type { Logger } from "@/core/debug.ts";
import { MiniEdithError } from "@/core/errors.ts";
import {
  AssistantJobs,
  jobFailure,
  memoryJobStore,
  withPartialReply,
  type JobProgress,
  type JobRecordStore,
} from "@/services/assistant/jobs.ts";
import {
  decodeBatchexecute,
  listConversationsPayload,
  listConversationsRpc,
  readConversationPayload,
  readConversationRpc,
} from "./batchexecute.ts";
import {
  decodeFrames,
  encodeFrame,
  geminiProtocolVersion,
  parseRequest,
  parseSessionName,
  type GeminiReply,
  type GeminiRequest,
  type GeminiSessionBinding,
  type ListRequest,
  type PromptReply,
  type PromptRequest,
  type ReadRequest,
  type StoredPromptRequest,
} from "./protocol.ts";
import type { GeminiSessionStore } from "./sessions.ts";
import {
  promptLoss,
  readConversationPage,
  readTurns,
  requireGrounding,
  verifyTurn,
  type GeminiConversationSummary,
  type GeminiTurn,
} from "./turn.ts";

/** One mode picker entry, as the browser found it. */
export interface GeminiModelOption {
  /** The entry's label without its version, the name `--model` takes. */
  model: string;
  label: string;
  modeId: string;
  available: boolean;
  selected: boolean;
}

/** One file to attach, with its bytes already decoded. */
export interface GeminiUpload {
  name: string;
  mimeType?: string;
  buffer: Buffer;
}

/**
 * The narrow port this service declares for itself, satisfied structurally by `GeminiBrowser`.
 *
 * The browser drives the page and runs `batchexecute` from inside it; everything that interprets what
 * Gemini stored lives here and in `turn.ts`, so a fake with recorded fixtures tests it without Chromium.
 */
export interface GeminiSession {
  started(): Promise<boolean>;
  signedIn(): Promise<boolean>;
  /** Whether Google's unusual-traffic page, not a missing session, stands where the app should be. */
  challenged(): Promise<boolean>;
  models(): Promise<GeminiModelOption[]>;
  /** Positions the page: a fresh chat with no argument, or the named conversation. */
  open(conversation?: string): Promise<void>;
  /**
   * Selects the model, or keeps the current one when none is named, attaches the files, sends the prompt,
   * and waits for the answer to finish.
   */
  ask(
    prompt: string,
    options: { model?: string; files: readonly GeminiUpload[]; timeoutMs?: number },
  ): Promise<{ conversation: string; modeId: string; label: string; elapsedMs: number }>;
  /** One `batchexecute` call from page context, returning the raw response body. */
  batchexecute(rpc: string, payload: unknown, conversation?: string): Promise<string>;
}

export interface GeminiDaemonOptions {
  socketPath: string;
  session: GeminiSession;
  logger?: Logger;
  sessions?: GeminiSessionStore;
  /** Where jobs persist; absent keeps them for the daemon's lifetime only. */
  jobs?: JobRecordStore;
  setMode?: (path: string, mode: number) => Promise<void>;
  /** Waits between read-back attempts; a test passes one that returns at once. */
  sleep?: (ms: number) => Promise<void>;
}

/** Owner-only, because a reachable socket is a reachable signed-in Google account. */
export const socketMode = 0o600;

/** How many turns one read-back asks for; the newest is the one being verified. */
const verifyTurnCount = 10;
/** How many turns `read` asks for. */
const transcriptTurnCount = 50;
/** One list page; the web app asks for 25. */
const listPageSize = 25;
/**
 * A finished answer can reach the page a moment before Gemini's record of it, so the read-back retries
 * this many times, a second apart, before verifying whatever it found.
 */
const readBackAttempts = 10;
const readBackDelayMs = 1000;

export class GeminiDaemon {
  private server: Server | undefined;
  private readonly clients = new Set<Socket>();
  private readonly startedAt = Date.now();
  private queue: Promise<unknown> = Promise.resolve();
  private busy = false;
  private resolveStopped: (() => void) | undefined;
  private readonly stoppedPromise: Promise<void>;
  private sessions = new Map<string, string>();
  private readonly jobs: AssistantJobs<PromptRequest, StoredPromptRequest, PromptReply>;

  constructor(private readonly options: GeminiDaemonOptions) {
    this.stoppedPromise = new Promise((resolve) => {
      this.resolveStopped = resolve;
    });
    this.jobs = new AssistantJobs({
      area: "gemini",
      store: options.jobs ?? memoryJobStore(),
      enqueue: (task) => this.enqueue(task),
      run: (request, progress) => this.answer(request, progress),
      describe: (request) => {
        const { kind: _kind, version: _version, files, ...rest } = request;
        return {
          kind: "prompt",
          session: parseSessionName(request.session),
          ...(typeof request.follow === "string" ? { conversation: request.follow } : {}),
          request: { ...rest, files: files.map((file) => file.name) },
        };
      },
      conversationOf: (reply) => reply.conversation,
    });
  }

  async listen(): Promise<void> {
    this.sessions = (await this.options.sessions?.load()) ?? new Map<string, string>();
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
          this.options.logger?.log({ level: "warn", message: "gemini.socket error", fields: { error: String(error) } }),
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
    let request: GeminiRequest;
    try {
      request = parseRequest(frame);
    } catch (error) {
      this.reply(socket, errorReply(error, "INVALID_ARGUMENT"));
      return;
    }
    if (request.kind === "status") {
      const browserOpen = await this.options.session.started().catch(() => false);
      const signedIn = browserOpen ? await this.options.session.signedIn().catch(() => false) : false;
      const challenged = browserOpen && !signedIn && (await this.options.session.challenged().catch(() => false));
      this.reply(socket, {
        kind: "status",
        browserOpen,
        signedIn,
        challenged,
        busy: this.busy,
        pid: process.pid,
        uptimeMs: Date.now() - this.startedAt,
        queued: this.jobs.queued(),
        ...(this.jobs.running() === undefined ? {} : { job: this.jobs.running() }),
      });
      return;
    }
    if (request.kind === "stop") {
      const running = this.jobs.running();
      if (running !== undefined && request.force !== true) {
        this.reply(socket, {
          kind: "error",
          message: `a turn is running (job ${running}); stop again with --force`,
          code: "BUSY",
        });
        return;
      }
      await this.jobs.cancelQueued();
      this.reply(socket, { kind: "stop" });
      socket.end();
      this.stop();
      return;
    }
    // Job requests answer from the daemon's own records, at once, whatever the queue holds.
    if (request.kind === "submit" || request.kind === "job" || request.kind === "jobs" || request.kind === "cancel") {
      try {
        if (request.kind === "submit") {
          this.reply(socket, { kind: "submitted", job: await this.jobs.submit(request.job) });
        } else if (request.kind === "job") {
          this.reply(socket, { kind: "job", job: this.jobs.get(request.id) });
        } else if (request.kind === "jobs") {
          this.reply(socket, { kind: "jobs", jobs: this.jobs.list(request.limit) });
        } else {
          this.reply(socket, { kind: "job", job: await this.jobs.cancel(request.id) });
        }
      } catch (error) {
        this.reply(socket, errorReply(error));
      }
      return;
    }
    // `prompt` answers on the socket that asked: run it as a job anyway, and wait for it here.
    if (request.kind === "prompt") {
      try {
        const { id } = await this.jobs.submit(request);
        const job = await this.jobs.settled(id);
        this.reply(socket, job.state === "done" && job.reply ? job.reply : errorReply(jobFailure("gemini", job.error)));
      } catch (error) {
        this.reply(socket, errorReply(error));
      }
      return;
    }
    // Reads are in-page fetches that never navigate, so they run beside a turn rather than behind it.
    // `models` opens the picker, which a turn also drives, so it queues with prompts.
    if (request.kind === "list" || request.kind === "read" || request.kind === "sessions") {
      try {
        this.reply(socket, await this.read(request));
      } catch (error) {
        this.reply(socket, errorReply(error));
      }
      return;
    }
    await this.enqueue(async () => {
      try {
        this.reply(socket, await this.listModels());
      } catch (error) {
        this.reply(socket, errorReply(error));
      }
    });
  }

  private async listModels(): Promise<GeminiReply> {
    const options = await this.options.session.models();
    return {
      kind: "models",
      models: options.map((option) => ({
        model: option.model,
        label: option.label,
        available: option.available,
        selected: option.selected,
      })),
    };
  }

  private async read(request: ListRequest | ReadRequest | { kind: "sessions" }): Promise<GeminiReply> {
    if (request.kind === "list") return { kind: "list", conversations: await this.listConversations(request.limit) };
    if (request.kind === "read") {
      const turns = await this.readTurns(request.conversation, transcriptTurnCount);
      if (turns.length === 0) throw new Error(`Gemini conversation ${request.conversation} has no turns`);
      const title = (await this.titles().catch(() => new Map<string, string>())).get(request.conversation);
      return { kind: "read", conversation: request.conversation, ...(title ? { title } : {}), turns };
    }
    return { kind: "sessions", sessions: await this.describeSessions() };
  }

  private async listConversations(limit: number): Promise<GeminiConversationSummary[]> {
    const conversations: GeminiConversationSummary[] = [];
    let token: string | undefined;
    do {
      const size = Math.min(listPageSize, limit - conversations.length);
      const body = await this.options.session.batchexecute(listConversationsRpc, listConversationsPayload(size, token));
      const page = readConversationPage(decodeBatchexecute(body, listConversationsRpc));
      conversations.push(...page.conversations);
      token = page.conversations.length === 0 ? undefined : page.next;
    } while (token !== undefined && conversations.length < limit);
    return conversations.slice(0, limit);
  }

  private async titles(): Promise<Map<string, string>> {
    const titles = new Map<string, string>();
    for (const summary of await this.listConversations(listPageSize)) titles.set(summary.id, summary.title);
    return titles;
  }

  private async describeSessions(): Promise<GeminiSessionBinding[]> {
    const bindings = [...this.sessions].map(([session, conversation]) => ({ session, conversation }));
    if (bindings.length === 0) return [];
    let titles = new Map<string, string>();
    try {
      titles = await this.titles();
    } catch (error) {
      this.options.logger?.log({
        level: "warn",
        message: "gemini.sessions titles could not be read",
        fields: { reason: message(error) },
      });
    }
    return bindings.map((binding) => {
      const title = titles.get(binding.conversation);
      return title === undefined ? binding : { ...binding, title };
    });
  }

  private async readTurns(conversation: string, count: number): Promise<GeminiTurn[]> {
    const body = await this.options.session.batchexecute(
      readConversationRpc,
      readConversationPayload(conversation, count),
      conversation,
    );
    return readTurns(decodeBatchexecute(body, readConversationRpc));
  }

  private async answer(request: PromptRequest, progress?: JobProgress): Promise<PromptReply> {
    this.busy = true;
    try {
      const session = parseSessionName(request.session);
      const target = this.resolveFollowTarget(request, session);
      progress?.conversation(target);
      await this.openTarget(target, request, session);
      // The newest recorded turn before sending, so the read-back can tell the new turn from it.
      const previous = target === undefined ? undefined : (await this.readTurns(target, 1)).at(-1)?.response;
      const files = request.files.map((file) => ({
        name: file.name,
        ...(file.mimeType === undefined ? {} : { mimeType: file.mimeType }),
        buffer: Buffer.from(file.data, "base64"),
      }));
      const sent = await this.options.session.ask(request.prompt, {
        ...(request.model === undefined ? {} : { model: request.model }),
        files,
        timeoutMs: request.timeoutMs,
      });
      progress?.conversation(sent.conversation);
      const model = request.model ?? modelNameFromLabel(sent.label);
      let turn: GeminiTurn;
      try {
        if (target !== undefined && sent.conversation !== target) {
          throw new MiniEdithError("UPSTREAM_ERROR", `turn did not continue ${target}`, { area: "gemini" });
        }
        turn = await this.readBack(sent.conversation, request.prompt, previous);
        verifyTurn(turn, {
          prompt: request.prompt,
          model,
          modeId: sent.modeId,
          files: request.files.map((file) => file.name),
          ...(target === undefined ? {} : { conversation: target }),
        });
      } catch (error) {
        throw mayHaveBeenSent(error, `before rerunning it, see: mini-edith gemini read ${sent.conversation}`);
      }
      // Bound before the grounding check, so an ungrounded answer can still be continued.
      await this.bind(session, turn.conversation);
      const reply: PromptReply = {
        kind: "prompt",
        answer: turn.answer,
        sources: turn.sources,
        prompt: turn.prompt,
        model,
        label: turn.label ?? sent.label,
        ...(turn.modelName ? { modelName: turn.modelName } : {}),
        conversation: turn.conversation,
        continued: target !== undefined,
        session,
        files: turn.files,
        searchRequired: request.search,
        elapsedMs: sent.elapsedMs,
      };
      if (request.search) {
        try {
          requireGrounding(turn);
        } catch (error) {
          // The answer arrived but is refused; its job keeps it beside the error.
          throw withPartialReply(error, reply);
        }
      }
      return reply;
    } finally {
      this.busy = false;
    }
  }

  /** Reads the newest turn back until Gemini has recorded the one just sent, or the attempts run out. */
  private async readBack(conversation: string, prompt: string, previous: string | undefined): Promise<GeminiTurn> {
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let newest: GeminiTurn | undefined;
    for (let attempt = 0; attempt < readBackAttempts; attempt += 1) {
      if (attempt > 0) await sleep(readBackDelayMs);
      try {
        newest = (await this.readTurns(conversation, verifyTurnCount)).at(-1);
      } catch (error) {
        // A conversation created moments ago can read back empty until Gemini stores it.
        if (!(error instanceof MiniEdithError && error.code === "UPSTREAM_ERROR") || attempt === readBackAttempts - 1) {
          throw error;
        }
        continue;
      }
      if (newest && newest.response !== previous && promptLoss(prompt, newest.prompt) === undefined) return newest;
    }
    if (!newest || newest.response === previous) {
      throw new MiniEdithError("UPSTREAM_ERROR", `Gemini did not record the turn in ${conversation}`, {
        area: "gemini",
      });
    }
    return newest;
  }

  /** As in ChatGPT's daemon: `--session` alone continues its binding; the unnamed default starts fresh. */
  private resolveFollowTarget(request: PromptRequest, session: string): string | undefined {
    if (request.fresh) return undefined;
    if (typeof request.follow === "string") return request.follow;
    const bound = this.sessions.get(session);
    if (request.follow === true) {
      if (bound === undefined) {
        throw new MiniEdithError(
          "PRECONDITION_FAILED",
          `There is no Gemini conversation to continue in session "${session}" yet. ` +
            "Prompt once without --continue, or pass --continue=<id> to continue a specific one.",
          { area: "gemini" },
        );
      }
      return bound;
    }
    return request.session === undefined ? undefined : bound;
  }

  private async openTarget(target: string | undefined, request: PromptRequest, session: string): Promise<void> {
    try {
      await this.options.session.open(target);
    } catch (error) {
      if (target !== undefined && target === this.sessions.get(session) && typeof request.follow !== "string") {
        throw new MiniEdithError(
          "PRECONDITION_FAILED",
          `Gemini session "${session}" is bound to conversation ${target}, which is no longer reachable. ` +
            `Rebind it: mini-edith gemini prompt "<text>" --session ${session} --new`,
          { area: "gemini", cause: error },
        );
      }
      throw error;
    }
  }

  private async bind(session: string, conversation: string): Promise<void> {
    if (this.sessions.get(session) === conversation) return;
    this.sessions.set(session, conversation);
    try {
      await this.options.sessions?.save(this.sessions);
    } catch (error) {
      this.options.logger?.log({
        level: "warn",
        message: "gemini.sessions file could not be written",
        fields: { reason: message(error) },
      });
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private reply(socket: Socket, reply: GeminiReply): void {
    if (socket.destroyed) return;
    socket.write(encodeFrame(reply));
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorReply(error: unknown, fallback?: "INVALID_ARGUMENT"): GeminiReply {
  if (error instanceof MiniEdithError) return { kind: "error", message: error.message, code: error.code };
  return { kind: "error", message: message(error), ...(fallback ? { code: fallback } : {}) };
}

export { geminiProtocolVersion };
