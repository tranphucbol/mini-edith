import { sentAlready, withNote, type PerplexityRead } from "@/browser/perplexity.ts";
import type { Logger } from "@/core/debug.ts";
import { MiniEdithError } from "@/core/errors.ts";
import { decodeUploads, type AssistantUpload } from "@/services/assistant/frames.ts";
import { withPartialReply, type JobProgress, type JobRecordStore } from "@/services/assistant/jobs.ts";
import type { PromptRequest } from "@/services/assistant/requests.ts";
import { AssistantServer, type HeldSession } from "@/services/assistant/server.ts";
import type { NamedSessionStore } from "@/services/assistant/session-store.ts";
import {
  modelNameFromLabel,
  readModelIds,
  readModels,
  readPlan,
  readUsage,
  type ModelIds,
  type PerplexityModel,
} from "./models.ts";
import {
  parseRequest,
  type PerplexityReadRequest,
  type PerplexityReply,
  type PerplexitySessionBinding,
  type PromptReply,
} from "./protocol.ts";
import {
  promptDifference,
  readConversation,
  readConversationList,
  requireContinuable,
  requireGrounding,
  unreadable,
  verifyTurn,
  type PerplexityConversation,
  type PerplexityConversationSummary,
  type PerplexityTurn,
} from "./thread.ts";

/** The narrow port this service declares for itself, satisfied structurally by `PerplexityBrowser`. */
export interface PerplexitySession extends HeldSession {
  /** Positions the page: a fresh conversation with no argument, or the named one. */
  open(conversation?: string): Promise<void>;
  /** Enters the prompt, sends it once, and waits until its answer has streamed. */
  ask(
    prompt: string,
    options: { model?: string; files: readonly AssistantUpload[]; timeoutMs?: number },
  ): Promise<{ conversation: string; elapsedMs: number }>;
  read(read: PerplexityRead): Promise<unknown>;
}

export interface PerplexityDaemonOptions {
  socketPath: string;
  session: PerplexitySession;
  logger?: Logger;
  sessions?: Pick<NamedSessionStore, "load" | "save">;
  /** Where jobs persist; absent keeps them for the daemon's lifetime only. */
  jobs?: JobRecordStore;
  setMode?: (path: string, mode: number) => Promise<void>;
  /** Waits between read-back attempts; a test passes one that returns at once. */
  sleep?: (ms: number) => Promise<void>;
}

const area = "perplexity";
/** One page of the conversation list, as the web app asks for it. */
const listPageSize = 20;
/** Computer tasks can fill a page, so a list ends here rather than walking through the whole history. */
const maxListPages = 10;
/** As many pages of one conversation as the web app itself follows. */
const maxConversationPages = 10;
/** A finished answer can take a moment to be saved, so the read-back asks again this often, this far apart. */
const readBackAttempts = 10;
const readBackDelayMs = 2_000;

export class PerplexityDaemon {
  private readonly server: AssistantServer<PromptRequest, PerplexityReadRequest, PromptReply>;

  constructor(private readonly options: PerplexityDaemonOptions) {
    this.server = new AssistantServer<PromptRequest, PerplexityReadRequest, PromptReply>({
      ...options,
      area,
      parse: parseRequest,
      answer: (request, progress) => this.answer(request, progress),
      handle: (request) => this.read(request),
      // A read may have to open Perplexity first, and a turn navigates away from under one.
      queued: () => true,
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

  private async read(request: PerplexityReadRequest): Promise<PerplexityReply> {
    switch (request.kind) {
      case "models":
        return { kind: "models", models: await this.models() };
      case "usage": {
        const account = await this.options.session.read({ kind: "account" });
        const usage = readUsage(await this.options.session.read({ kind: "usage" }));
        return { kind: "usage", plan: readPlan(account), usage };
      }
      case "list":
        return { kind: "list", ...(await this.listConversations(request.limit)) };
      case "sessions":
        return { kind: "sessions", sessions: await this.describeSessions() };
      case "read": {
        const conversation = await this.conversation(request.conversation, await this.modelIds());
        if (conversation.turns.length === 0) {
          throw new MiniEdithError("NOT_FOUND", `Perplexity conversation ${request.conversation} has no turns`, {
            area,
          });
        }
        return { kind: "read", conversation: request.conversation, ...conversation };
      }
    }
  }

  /** Titles come from one page of the list; a session whose conversation is older goes without. */
  private async describeSessions(): Promise<PerplexitySessionBinding[]> {
    const bindings = this.server.sessions();
    if (bindings.length === 0) return [];
    const recent = await this.listConversations(listPageSize).catch(() => undefined);
    return bindings.map((binding) => {
      const title = recent?.conversations.find((entry) => entry.id === binding.conversation)?.title;
      return title === undefined ? binding : { ...binding, title };
    });
  }

  private async models(): Promise<PerplexityModel[]> {
    const plan = readPlan(await this.options.session.read({ kind: "account" }));
    return readModels(await this.options.session.read({ kind: "models" }), plan);
  }

  private async modelIds(): Promise<ModelIds> {
    return readModelIds(await this.options.session.read({ kind: "models" }));
  }

  /** The newest conversations; `truncated` when the page cap ended the list before `limit` or its real end. */
  private async listConversations(
    limit: number,
  ): Promise<{ conversations: PerplexityConversationSummary[]; truncated: boolean }> {
    const conversations: PerplexityConversationSummary[] = [];
    let more = true;
    for (let page = 0; more && page < maxListPages && conversations.length < limit; page += 1) {
      const offset = page * listPageSize;
      const reply = readConversationList(
        await this.options.session.read({ kind: "conversations", limit: listPageSize, offset }),
      );
      conversations.push(...reply.conversations);
      more = reply.more;
    }
    return { conversations: conversations.slice(0, limit), truncated: more && conversations.length < limit };
  }

  /** A whole saved conversation; one that goes on past the cap is an error, never a shorter conversation. */
  private async conversation(id: string, ids: ModelIds): Promise<PerplexityConversation> {
    const turns: PerplexityTurn[] = [];
    let title: string | undefined;
    let cursor: string | undefined;
    for (let page = 0; page < maxConversationPages; page += 1) {
      const reply = readConversation(
        await this.options.session.read({ kind: "conversation", id, ...(cursor === undefined ? {} : { cursor }) }),
      );
      title ??= reply.title;
      turns.push(...reply.turns);
      if (reply.next === undefined) {
        if (new Set(turns.map((turn) => turn.id)).size !== turns.length) {
          throw unreadable("a conversation names one turn twice");
        }
        return { ...(title === undefined ? {} : { title }), turns: turns.map((turn) => named(turn, ids)) };
      }
      cursor = reply.next;
    }
    throw new MiniEdithError("UPSTREAM_ERROR", `Perplexity conversation ${id} is too long to read whole.`, { area });
  }

  /** Opens the target and learns what the read-back needs; anything that fails here has sent nothing. */
  private async prepare(request: PromptRequest, target: string | undefined) {
    const { session } = this.options;
    await session.open(target).catch((error: unknown) => {
      // Only a conversation that is gone unbinds a session; signed out or challenged, the binding still holds.
      const gone = error instanceof MiniEdithError && error.code === "NOT_FOUND";
      if (!gone) throw error;
      return this.server.openTarget(target, request, () => Promise.reject(error));
    });
    const ids = await this.modelIds();
    const model = request.model === undefined ? undefined : choose(await this.models(), request.model);
    const earlier = new Set<string>();
    if (target !== undefined) {
      const conversation = await this.conversation(target, ids);
      requireContinuable(conversation, target);
      for (const turn of conversation.turns) earlier.add(turn.id);
    }
    return { ids, model, earlier };
  }

  private async answer(request: PromptRequest, progress: JobProgress): Promise<PromptReply> {
    const { session } = this.options;
    const name = this.server.sessionOf(request);
    const target = this.server.followTarget(request);
    progress.conversation(target);
    const { ids, model, earlier } = await this.prepare(request, target).catch((error: unknown) => {
      throw withNote(error, "Nothing was sent.");
    });
    const sent = await session.ask(request.prompt, {
      ...(model === undefined ? {} : { model: model.label }),
      files: decodeUploads(request.files),
      ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    });
    progress.conversation(sent.conversation);
    let turn: PerplexityTurn;
    try {
      if (target !== undefined && sent.conversation !== target) {
        throw new MiniEdithError("UPSTREAM_ERROR", `The turn did not continue ${target}.`, { area });
      }
      turn = await this.readBack(sent.conversation, request.prompt, earlier, ids);
      verifyTurn(turn, {
        prompt: request.prompt,
        files: request.files.map((file) => file.name),
        ...(model === undefined ? {} : { label: model.label }),
      });
    } catch (error) {
      throw sentAlready(error, "was", `before rerunning it, see: mini-edith perplexity read ${sent.conversation}`);
    }
    // Bound before the grounding check, so an answer without sources can still be continued.
    await this.server.bind(name, sent.conversation);
    const label = turn.label ?? turn.modelName ?? "";
    const reply: PromptReply = {
      kind: "prompt",
      answer: turn.answer,
      sources: turn.sources,
      prompt: turn.prompt,
      model: turn.label === undefined ? label : modelNameFromLabel(turn.label),
      label,
      mode: turn.mode,
      conversation: sent.conversation,
      continued: target !== undefined,
      session: name,
      files: turn.files,
      searchRequired: request.search,
      elapsedMs: sent.elapsedMs,
    };
    if (request.search) {
      try {
        requireGrounding(turn, sent.conversation);
      } catch (error) {
        // The answer arrived but is refused; its job keeps it beside the error.
        throw withPartialReply(error, reply);
      }
    }
    return reply;
  }

  /** Reads back until Perplexity has saved the one turn that was not there before as finished, or gives up. */
  private async readBack(
    conversation: string,
    prompt: string,
    earlier: ReadonlySet<string>,
    ids: ModelIds,
  ): Promise<PerplexityTurn> {
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let newest: PerplexityTurn | undefined;
    for (let attempt = 1; attempt <= readBackAttempts; attempt += 1) {
      if (attempt > 1) await sleep(readBackDelayMs);
      let added: PerplexityTurn[];
      try {
        added = (await this.conversation(conversation, ids)).turns.filter((turn) => !earlier.has(turn.id));
      } catch (error) {
        if (attempt === readBackAttempts) throw error;
        continue;
      }
      if (added.length > 1) {
        throw new MiniEdithError("UPSTREAM_ERROR", `${conversation} gained more turns than the one sent.`, { area });
      }
      newest = added[0];
      if (!newest || newest.state === "answering") continue;
      if (newest.state === "failed" || promptDifference(prompt, newest.prompt) === undefined) return newest;
    }
    if (!newest) {
      throw new MiniEdithError("UPSTREAM_ERROR", `Perplexity did not record the turn in ${conversation}.`, { area });
    }
    if (newest.state === "answering") {
      throw new MiniEdithError("UPSTREAM_ERROR", `Perplexity has not finished the turn in ${conversation}.`, { area });
    }
    return newest;
  }
}

/** Adds the model's label, and its mode when that is not Search: a Research turn can show only in its model. */
function named(turn: PerplexityTurn, { labels, modes }: ModelIds): PerplexityTurn {
  const label = labels.get(turn.modelName ?? "");
  const mode = modes.get(turn.modelName ?? "");
  return {
    ...turn,
    ...(label === undefined ? {} : { label }),
    ...(mode === undefined || mode === "search" ? {} : { mode }),
  };
}

function choose(models: readonly PerplexityModel[], name: string): PerplexityModel {
  const model = models.find((entry) => entry.model === name);
  if (model?.available) return model;
  const offered = models.filter((entry) => entry.available).map((entry) => entry.model);
  throw new MiniEdithError(
    "PERPLEXITY_MODEL_UNAVAILABLE",
    `Model ${name} is not available on this account. Choose one of: ${offered.join(", ")}.`,
    { area },
  );
}
