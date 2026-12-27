import { chmod, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { mayHaveBeenSent } from "@/browser/chatgpt.ts";
import { failureReason, type Logger } from "@/core/debug.ts";
import { MiniEdithError } from "@/core/errors.ts";
import {
  AssistantJobs,
  jobFailure,
  memoryJobStore,
  type JobProgress,
  type JobRecordStore,
} from "@/services/assistant/jobs.ts";
import { lacksGenUiRendition, resolveCitations } from "./citations.ts";
import { applyStream, conversationId, selectAnswer, type ChatGptMessageEnvelope } from "./delta.ts";
import {
  decodeFrames,
  encodeFrame,
  maxImageBytes,
  parseRequest,
  parseSessionName,
  protocolVersion,
  type ChatGptFilePayload,
  type ChatGptReply,
  type ChatGptRequest,
  type ChatGptSessionBinding,
  type ImageReply,
  type ImageRequest,
  type ListRequest,
  type PromptReply,
  type PromptRequest,
  type ReadRequest,
  type StoredImageReply,
  type StoredJobRequest,
} from "./protocol.ts";
import type { ChatGptSessionStore } from "./sessions.ts";
import { readConversationList, readTranscript, storedMessage } from "./transcript.ts";

/**
 * The narrow port this service declares for itself, satisfied structurally by `ChatGptBrowser`.
 *
 * What matters is not the method count but that a plain object with no Chromium still satisfies it,
 * which is what lets the daemon's queueing, framing, session bookkeeping, and error mapping be tested
 * without launching a browser. The two read methods return parsed JSON precisely so a fake can supply a
 * recorded fixture; interpreting that JSON is `transcript.ts`'s job, not the browser's.
 */
export interface ChatGptSession {
  /** Whether a browser window is still owned, which `signedIn` cannot express. */
  started(): Promise<boolean>;
  signedIn(timeoutMs?: number): Promise<boolean>;
  /** Whether the window is parked on Cloudflare's interstitial, which `signedIn: false` cannot express. */
  challenged(): Promise<boolean>;
  ask(
    prompt: string,
    options: { search: boolean; conversation?: string; timeoutMs?: number; files?: readonly ChatGptFilePayload[] },
  ): Promise<{
    raw: string;
    searchRequested: boolean;
    prompt: string;
    conversation?: string;
    /** The names of the files the outgoing message carried. */
    files: readonly string[];
    elapsedMs: number;
  }>;
  /**
   * One image turn: send, then wait for the file the stream never carries.
   *
   * Separate from `ask` rather than a mode of it, because their completion contracts differ — `ask` is
   * done when its stream closes and this is not. `stream` is handed in rather than reached for, so the
   * browser never grows a second copy of `delta.ts`'s applier.
   */
  askForImage(
    prompt: string,
    options: {
      conversation?: string;
      timeoutMs?: number;
      maxBytes: number;
      stream: {
        conversation(raw: string): string | undefined;
        assistantText(raw: string): string | undefined;
      };
    },
  ): Promise<{
    raw: string;
    prompt: string;
    conversation?: string;
    /** Base64; never logged and never rendered. */
    data: string;
    fileId: string;
    fileName: string;
    mimeType: string;
    bytes: number;
    width?: number;
    height?: number;
    additional: readonly { fileId: string; fileName: string; bytes: number }[];
    elapsedMs: number;
  }>;
  archive(conversation: string): Promise<boolean>;
  /** Positions the page: a fresh thread with no argument, or the named conversation. */
  open(conversation?: string): Promise<void>;
  /** The recent conversation list, parsed, for `readConversationList` to interpret. */
  listConversations(limit: number, offset: number): Promise<unknown>;
  /** One conversation's stored message tree, parsed, for `readTranscript` to walk. */
  fetchConversation(conversation: string): Promise<unknown>;
}

export interface ChatGptDaemonOptions {
  socketPath: string;
  session: ChatGptSession;
  logger?: Logger;
  /**
   * Where named-session bindings persist. Absent keeps them in memory for the daemon's lifetime, which
   * is what a test that does not care about restarts wants.
   */
  sessions?: ChatGptSessionStore;
  /** Where jobs and their images persist; absent keeps them for the daemon's lifetime only. */
  jobs?: JobRecordStore;
  /** Only the socket mode matters to callers; exposed so a test can assert it without a real chmod. */
  setMode?: (path: string, mode: number) => Promise<void>;
}

/** Owner-only, because a reachable socket is a reachable authenticated ChatGPT session. */
export const socketMode = 0o600;

/**
 * How far back `sessions` looks for a binding's current title.
 *
 * A session prompted recently is near the top of a recency-ordered list, and a title is decoration
 * beside the id, so this buys the common case one request rather than one per binding.
 */
const sessionTitleLookupLimit = 50;

/**
 * How an image turn's captured stream is interpreted, handed to the session rather than reached for.
 *
 * `src/browser/` may not import a service, and more to the point should not: `delta.ts`'s applier is the
 * one place that knows the stream's operations are sticky, and a second approximate copy of it is the
 * exact fault that module was written to prevent. So the browser polls and downloads, and this answers
 * the two questions it cannot answer for itself — which conversation the turn opened, and whether the
 * model said something instead of drawing.
 */
const imageStreamReader = {
  conversation: (raw: string): string | undefined => conversationId(applyStream(raw)),
  assistantText: (raw: string): string | undefined => {
    const envelope = selectAnswer(applyStream(raw));
    if (!envelope) return undefined;
    // Resolved rather than raw, so a refusal carrying citation sentinels reads as text a human can use.
    const text = resolveCitations(envelope).answer.trim();
    return text.length > 0 ? text : undefined;
  },
};

export class ChatGptDaemon {
  private server: Server | undefined;
  private readonly clients = new Set<Socket>();
  private readonly startedAt = Date.now();
  private queue: Promise<unknown> = Promise.resolve();
  private busy = false;
  private resolveStopped: (() => void) | undefined;
  private readonly stoppedPromise: Promise<void>;
  /**
   * Which conversation each named session last answered in.
   *
   * A map rather than one field, because a single field cannot serve two interleaved lines of work: the
   * second prompt would retarget it and the first would silently continue the wrong thread from then on. Hydrated once in `listen()` and thereafter written and read only inside the
   * serialized `answer()`, so two prompts cannot interleave their view of it.
   */
  private sessions = new Map<string, string>();
  private readonly store: JobRecordStore;
  private readonly jobs: AssistantJobs<PromptRequest | ImageRequest, StoredJobRequest, PromptReply | StoredImageReply>;

  constructor(private readonly options: ChatGptDaemonOptions) {
    this.stoppedPromise = new Promise((resolve) => {
      this.resolveStopped = resolve;
    });
    this.store = options.jobs ?? memoryJobStore();
    this.jobs = new AssistantJobs({
      area: "chatgpt",
      store: this.store,
      enqueue: (task) => this.enqueue(task),
      run: (request, progress, id) => this.runTurn(request, progress, id),
      describe: (request) => ({
        kind: request.kind,
        session: parseSessionName(request.session),
        ...(typeof request.follow === "string" ? { conversation: request.follow } : {}),
        request: storedRequest(request),
      }),
      conversationOf: (reply) => reply.conversationId,
    });
  }

  /**
   * Binds the socket, replacing a leftover file from a crashed run.
   *
   * The profile lock, not the socket file, is what proves no second daemon is live. So an existing socket
   * here is an artifact rather than a rival, and removing it is safe.
   */
  async listen(): Promise<void> {
    // Before the socket is reachable, so the first prompt to arrive already sees the bindings a
    // previous daemon left behind rather than racing the read that loads them.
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
          this.options.logger?.log({
            level: "warn",
            message: "chatgpt.socket error",
            fields: { error: String(error) },
          }),
        );
        resolve();
      });
    });
    await (this.options.setMode ?? chmod)(this.options.socketPath, socketMode);
  }

  /** Resolves once a client asked the daemon to stop, or `stop()` was called directly. */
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
    let request: ChatGptRequest;
    try {
      request = parseRequest(frame);
    } catch (error) {
      this.reply(socket, errorReply(error));
      return;
    }
    if (request.kind === "status") {
      const browserOpen = await this.options.session.started().catch(() => false);
      // Skipped rather than caught when there is no window: `signedIn` would only throw, and asking
      // anyway pays the composer timeout to learn something already known.
      const signedIn = browserOpen ? await this.options.session.signedIn().catch(() => false) : false;
      const challenged = browserOpen && !signedIn ? await this.options.session.challenged().catch(() => false) : false;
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
      // A stop while a turn runs would lose its answer, so it takes `--force`; queued jobs are cancelled.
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
        this.reply(socket, await this.jobRequest(request));
      } catch (error) {
        this.reply(socket, errorReply(error));
      }
      return;
    }
    // Reads run outside the queue deliberately. They need the page but not the composer, and both are
    // `fetch` calls from page context that never navigate, so they are safe while a turn streams —
    // whereas queueing a transcript read behind a five-minute answer would be gratuitous.
    if (request.kind !== "prompt" && request.kind !== "image") {
      try {
        this.reply(socket, await this.read(request));
      } catch (error) {
        this.reply(socket, errorReply(error));
      }
      return;
    }
    // `prompt` and `image` answer on the socket that asked: the turn runs as a job anyway, queued behind the
    // others, and this socket waits for it.
    try {
      const { id } = await this.jobs.submit(request);
      const job = await this.jobs.settled(id);
      if (job.state !== "done" || !job.reply) throw jobFailure("chatgpt", job.error);
      this.reply(socket, await this.inlineReply(job.reply));
    } catch (error) {
      this.reply(socket, errorReply(error));
    }
  }

  /** `submit`, `job`, `jobs`, and `cancel`, answered from the job records. */
  private async jobRequest(
    request: Extract<ChatGptRequest, { kind: "submit" | "job" | "jobs" | "cancel" }>,
  ): Promise<ChatGptReply> {
    switch (request.kind) {
      case "submit":
        return { kind: "submitted", job: await this.jobs.submit(request.job) };
      case "jobs":
        return { kind: "jobs", jobs: this.jobs.list(request.limit) };
      case "cancel":
        return { kind: "job", job: await this.jobs.cancel(request.id) };
      case "job": {
        const job = this.jobs.get(request.id);
        if (request.image !== true || job.state !== "done" || job.reply?.kind !== "image") return { kind: "job", job };
        return { kind: "job", job, imageData: (await this.store.readArtifact(job.reply.path)).toString("base64") };
      }
    }
  }

  /** A stored reply as the blocking `prompt` and `image` kinds answer it: an image's bytes inline. */
  private async inlineReply(reply: PromptReply | StoredImageReply): Promise<PromptReply | ImageReply> {
    if (reply.kind === "prompt") return reply;
    const { path, ...rest } = reply;
    return { ...rest, data: (await this.store.readArtifact(path)).toString("base64") };
  }

  /**
   * One job's turn. One browser cannot interleave two turns, so jobs are serialized rather than
   * rejected: a second job waits in the queue instead of losing its prompt. An image drives the same
   * composer, so it queues too, and its bytes are written beside the job rather than kept in the record.
   */
  private async runTurn(
    request: PromptRequest | ImageRequest,
    progress: JobProgress,
    id: string,
  ): Promise<PromptReply | StoredImageReply> {
    try {
      if (request.kind === "prompt") return await this.answer(request, progress);
      const { data, ...rest } = await this.generate(request, progress);
      const path = await this.store
        .writeArtifact(id, imageExtension(rest.mimeType), Buffer.from(data, "base64"))
        .catch((error: unknown) => {
          throw mayHaveBeenSent(error, rest.conversationId);
        });
      return { ...rest, path };
    } catch (error) {
      // The caller reads the message from the job, but a detached daemon's log is the only record that
      // says when a turn failed.
      this.options.logger?.log({
        level: "warn",
        message: "chatgpt.turn failed",
        fields: { kind: request.kind, reason: failureReason(error) },
      });
      throw error;
    }
  }

  /** Answers the three requests that send no prompt. */
  private async read(request: ListRequest | ReadRequest | { kind: "sessions" }): Promise<ChatGptReply> {
    if (request.kind === "list") {
      const raw = await this.options.session.listConversations(request.limit, request.offset);
      return { kind: "list", conversations: readConversationList(raw) };
    }
    if (request.kind === "read") {
      const transcript = readTranscript(
        await this.options.session.fetchConversation(request.conversation),
        this.warnDrawings,
      );
      return { kind: "read", conversation: transcript.conversation, title: transcript.title, turns: transcript.turns };
    }
    return { kind: "sessions", sessions: await this.describeSessions() };
  }

  /**
   * The bindings, with each conversation's current title where the recent list still names it.
   *
   * Titles are read rather than stored, because ChatGPT retitles a thread from its own contents after
   * the first turn and a persisted copy would go stale with nothing to say so. A failed or short list
   * costs a title, never a binding: the id is the part that matters and it comes from the store.
   */
  private async describeSessions(): Promise<ChatGptSessionBinding[]> {
    const bindings = [...this.sessions].map(([session, conversation]) => ({ session, conversation }));
    if (bindings.length === 0) return [];
    const titles = new Map<string, string>();
    try {
      const raw = await this.options.session.listConversations(sessionTitleLookupLimit, 0);
      for (const summary of readConversationList(raw)) titles.set(summary.id, summary.title);
    } catch (error) {
      this.options.logger?.log({
        level: "warn",
        message: "chatgpt.sessions titles could not be read",
        fields: { reason: message(error) },
      });
    }
    return bindings.map((binding) => {
      const title = titles.get(binding.conversation);
      return title === undefined ? binding : { ...binding, title };
    });
  }

  /**
   * The stored copy of a generative-UI answer the stream delivered as bare markup.
   *
   * The Markdown rendition `resolveCitations` reads such an answer by is part of the stored message;
   * when the stream did not carry it, the same message is read back from the conversation. Never
   * fatal: without it the answer is still returned as it streamed.
   */
  private async withRendition(
    envelope: ChatGptMessageEnvelope,
    conversation: string | undefined,
  ): Promise<ChatGptMessageEnvelope> {
    const id = envelope.message?.id;
    if (!conversation || !id || !lacksGenUiRendition(envelope)) return envelope;
    try {
      const stored = storedMessage(await this.options.session.fetchConversation(conversation), id);
      if (stored) return { ...envelope, message: stored };
      this.options.logger?.log({ level: "warn", message: "chatgpt.answer stored message not found" });
    } catch (error) {
      this.options.logger?.log({
        level: "warn",
        message: "chatgpt.answer stored message could not be read",
        fields: { reason: message(error) },
      });
    }
    return envelope;
  }

  private readonly warnDrawings = (reason: string): void => {
    this.options.logger?.log({
      level: "warn",
      message: "chatgpt.answer drawings could not be read",
      fields: { reason },
    });
  };

  private async answer(request: PromptRequest, progress?: JobProgress): Promise<PromptReply> {
    this.busy = true;
    try {
      const session = parseSessionName(request.session);
      const target = this.resolveFollowTarget(request, session);
      progress?.conversation(target);
      // A fresh thread with no target, so an earlier answer never becomes hidden context for a later one
      // unless the caller asked to continue it.
      await this.openTarget(target, request, session);
      const turn = await this.options.session.ask(request.prompt, {
        search: request.search,
        conversation: target,
        timeoutMs: request.timeoutMs,
        files: request.files ?? [],
      });
      const stream = applyStream(turn.raw);
      const envelope = selectAnswer(stream);
      const conversation = conversationId(stream) ?? turn.conversation;
      if (!envelope) throw mayHaveBeenSent("ChatGPT streamed no assistant message.", conversation);
      const resolved = resolveCitations(await this.withRendition(envelope, conversation), this.warnDrawings);
      // Bound only on success, and kept even if a later turn lands on an unreachable thread: the `open`
      // guard already fails that turn loudly and names the rebind, so retention costs nothing.
      if (conversation) await this.bind(session, conversation);
      let archived = false;
      if (request.archive && conversation) {
        // Never fatal: the answer is already in hand, and losing the archive costs only sidebar tidiness.
        archived = await this.options.session.archive(conversation).catch(() => false);
        if (!archived) this.options.logger?.log({ level: "warn", message: "chatgpt.archive failed" });
      }
      return {
        kind: "prompt",
        answer: resolved.answer,
        citations: resolved.citations,
        images: resolved.images,
        prompt: turn.prompt,
        conversationId: conversation,
        searchRequested: turn.searchRequested,
        archived,
        continued: target !== undefined,
        session,
        files: turn.files,
        elapsedMs: turn.elapsedMs,
      };
    } finally {
      this.busy = false;
    }
  }

  /**
   * Answers one image turn, through the same queue and the same session bookkeeping as a prompt.
   *
   * The base64 payload is put in the reply and nowhere else: it is never logged, and the adapter that
   * receives it writes the file rather than rendering it.
   */
  private async generate(request: ImageRequest, progress?: JobProgress): Promise<ImageReply> {
    this.busy = true;
    try {
      const session = parseSessionName(request.session);
      const target = this.resolveFollowTarget(request, session);
      progress?.conversation(target);
      await this.openTarget(target, request, session);
      const turn = await this.options.session.askForImage(request.prompt, {
        conversation: target,
        timeoutMs: request.timeoutMs,
        // The cap lives here rather than in the browser, because it exists to bound what crosses this
        // socket and what `decodeFrames` accumulates on the other side of it.
        maxBytes: maxImageBytes,
        stream: imageStreamReader,
      });
      const conversation = conversationId(applyStream(turn.raw)) ?? turn.conversation;
      if (conversation) await this.bind(session, conversation);
      let archived = false;
      if (request.archive && conversation) {
        // Never fatal: the image is already in hand, and losing the archive costs only sidebar tidiness.
        archived = await this.options.session.archive(conversation).catch(() => false);
        if (!archived) this.options.logger?.log({ level: "warn", message: "chatgpt.archive failed" });
      }
      return {
        kind: "image",
        data: turn.data,
        fileId: turn.fileId,
        fileName: turn.fileName,
        mimeType: turn.mimeType,
        bytes: turn.bytes,
        width: turn.width,
        height: turn.height,
        prompt: turn.prompt,
        conversationId: conversation,
        additional: turn.additional,
        archived,
        continued: target !== undefined,
        elapsedMs: turn.elapsedMs,
      };
    } finally {
      this.busy = false;
    }
  }

  /**
   * Picks the conversation this turn must land in.
   *
   * Naming a session is itself a statement that the thread continues, so `--session <name>` alone
   * resolves that name's binding and only opens a fresh thread the first time the name is used. The
   * unnamed default deliberately does not: a bare `mini-edith chatgpt prompt` must keep opening a new thread,
   * because an earlier answer becoming hidden context for an unrelated question is exactly the surprise
   * this command has always avoided. `--new` overrides both, and `--continue=<id>` names a thread
   * outright without consulting any binding.
   */
  private resolveFollowTarget(request: PromptRequest | ImageRequest, session: string): string | undefined {
    // Only a prompt can be made fresh; an image turn has no `--new`, so it never overrides a binding.
    if (request.kind === "prompt" && request.fresh) return undefined;
    if (typeof request.follow === "string") return request.follow;
    const bound = this.sessions.get(session);
    if (request.follow === true) {
      if (bound === undefined) {
        throw new Error(
          `There is no ChatGPT conversation to continue in session "${session}" yet. ` +
            "Prompt once without --continue, or pass --continue=<id> to continue a specific one.",
        );
      }
      return bound;
    }
    return request.session === undefined ? undefined : bound;
  }

  /**
   * Positions the page, turning a binding that no longer resolves into a rebindable failure.
   *
   * A conversation deleted in the ChatGPT app does not 404; `open` settles the navigation and reads the
   * URL to catch it. Without this rewrite the caller would be told to "rerun without --continue" for a
   * turn that never passed `--continue`, and the name would stay bound to a thread that cannot answer.
   */
  private async openTarget(
    target: string | undefined,
    request: PromptRequest | ImageRequest,
    session: string,
  ): Promise<void> {
    try {
      await this.options.session.open(target);
    } catch (error) {
      if (target !== undefined && target === this.sessions.get(session) && typeof request.follow !== "string") {
        throw new Error(
          `ChatGPT session "${session}" is bound to conversation ${target}, which is no longer reachable. ` +
            `Rebind it: mini-edith chatgpt prompt "<text>" --session ${session} --new`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  /** Records the binding and persists the whole map, without letting a write failure lose the answer. */
  private async bind(session: string, conversation: string): Promise<void> {
    if (this.sessions.get(session) === conversation) return;
    this.sessions.set(session, conversation);
    try {
      await this.options.sessions?.save(this.sessions);
    } catch (error) {
      // The turn succeeded and the binding is live in memory; all that is lost is surviving a restart.
      this.options.logger?.log({
        level: "warn",
        message: "chatgpt.sessions file could not be written",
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

  private reply(socket: Socket, reply: ChatGptReply): void {
    if (socket.destroyed) return;
    socket.write(encodeFrame(reply));
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorReply(error: unknown): ChatGptReply {
  if (error instanceof MiniEdithError) return { kind: "error", message: error.message, code: error.code };
  return { kind: "error", message: message(error) };
}

/** The stored request: attached files reduced to their names, so no file's bytes reach the disk. */
function storedRequest(request: PromptRequest | ImageRequest): StoredJobRequest {
  if (request.kind === "image") {
    const { version: _version, ...rest } = request;
    return rest;
  }
  const { version: _version, files, ...rest } = request;
  return { ...rest, ...(files && files.length > 0 ? { files: files.map((file) => file.name) } : {}) };
}

const imageExtensions: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

function imageExtension(mimeType: string): string {
  return imageExtensions[mimeType] ?? "bin";
}

export { protocolVersion };
