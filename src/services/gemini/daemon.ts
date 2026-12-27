import { mayHaveBeenSent, modelNameFromLabel } from "@/browser/gemini.ts";
import type { Logger } from "@/core/debug.ts";
import { MiniEdithError } from "@/core/errors.ts";
import { decodeUploads, type AssistantUpload } from "@/services/assistant/frames.ts";
import { withPartialReply, type JobProgress, type JobRecordStore } from "@/services/assistant/jobs.ts";
import { AssistantServer } from "@/services/assistant/server.ts";
import {
  decodeBatchexecute,
  listConversationsPayload,
  listConversationsRpc,
  readConversationPayload,
  readConversationRpc,
} from "./batchexecute.ts";
import {
  geminiProtocolVersion,
  parseRequest,
  type GeminiReply,
  type ModelsRequest,
  type GeminiSessionBinding,
  type ListRequest,
  type PromptReply,
  type PromptRequest,
  type ReadRequest,
  type SessionsRequest,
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
export type GeminiUpload = AssistantUpload;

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

export { socketMode } from "@/services/assistant/server.ts";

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

/** The requests the shared server leaves to Gemini. */
type ReadRequests = ListRequest | ReadRequest | SessionsRequest | ModelsRequest;

export class GeminiDaemon {
  private readonly server: AssistantServer<PromptRequest, ReadRequests, PromptReply>;

  constructor(private readonly options: GeminiDaemonOptions) {
    this.server = new AssistantServer<PromptRequest, ReadRequests, PromptReply>({
      ...options,
      area: "gemini",
      parse: parseRequest,
      answer: (request, progress) => this.answer(request, progress),
      handle: (request) => (request.kind === "models" ? this.listModels() : this.read(request)),
      // Reads are in-page fetches that never navigate, so they run beside a turn rather than behind it.
      // `models` opens the picker, which a turn also drives, so it queues with prompts.
      queued: (request) => request.kind === "models",
    });
  }

  listen(): Promise<void> {
    return this.server.listen();
  }

  stopped(): Promise<void> {
    return this.server.stopped();
  }

  stop(): void {
    this.server.stop();
  }

  close(): Promise<void> {
    return this.server.close();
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

  private async read(request: ListRequest | ReadRequest | SessionsRequest): Promise<GeminiReply> {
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
    const bindings = this.server.sessions();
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

  private async answer(request: PromptRequest, progress: JobProgress): Promise<PromptReply> {
    const session = this.server.sessionOf(request);
    const target = this.server.followTarget(request);
    progress.conversation(target);
    await this.server.openTarget(target, request, () => this.options.session.open(target));
    // The newest recorded turn before sending, so the read-back can tell the new turn from it.
    const previous = target === undefined ? undefined : (await this.readTurns(target, 1)).at(-1)?.response;
    const sent = await this.options.session.ask(request.prompt, {
      ...(request.model === undefined ? {} : { model: request.model }),
      files: decodeUploads(request.files),
      timeoutMs: request.timeoutMs,
    });
    progress.conversation(sent.conversation);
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
    await this.server.bind(session, turn.conversation);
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
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export { geminiProtocolVersion };
