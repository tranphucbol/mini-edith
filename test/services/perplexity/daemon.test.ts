import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { PerplexityRead } from "@/browser/perplexity.ts";
import { MiniEdithError } from "@/core/errors.ts";
import { JobStore } from "@/services/assistant/jobs.ts";
import { NamedSessionStore } from "@/services/assistant/session-store.ts";
import { socketMode } from "@/services/assistant/server.ts";
import { callPerplexity, perplexityJobs } from "@/services/perplexity/client.ts";
import { PerplexityDaemon, type PerplexitySession } from "@/services/perplexity/daemon.ts";
import { perplexityProtocolVersion as version } from "@/services/perplexity/protocol.ts";
import { account, conversationId, entry, listed, modelConfig, rateLimit, saved } from "./records.ts";

const question = "What is the capital of France?";

interface FakeOptions {
  before?: Record<string, unknown>[];
  /** What each read after the send answers; the last one repeats. */
  after?: Record<string, unknown>[][];
  conversation?: string;
  ask?: () => Promise<never>;
  open?: () => Promise<void>;
  /** The saved conversation's reply before the send, whatever it is. */
  raw?: unknown;
  /** Answers one page of the conversation list. */
  list?: (offset: number) => unknown;
}

function fakeSession(options: FakeOptions = {}) {
  const calls: string[] = [];
  const after = [...(options.after ?? [[entry()]])];
  let sent = false;
  let running = 0;
  const exclusive = async <T>(run: () => T): Promise<T> => {
    running += 1;
    if (running > 1) throw new Error("two calls used the page at once");
    await new Promise((resolve) => setTimeout(resolve, 1));
    running -= 1;
    return run();
  };
  const session: PerplexitySession = {
    started: async () => true,
    signedIn: async () => true,
    challenged: async () => false,
    open: async (conversation) => {
      await options.open?.();
      await exclusive(() => void calls.push(`open:${conversation ?? "new"}`));
    },
    ask: async (prompt, { model, files }) => {
      calls.push(`ask:${model ?? "current"}:${files.map((file) => file.name).join(",")}:${prompt}`);
      if (options.ask) return options.ask();
      sent = true;
      return exclusive(() => ({ conversation: options.conversation ?? conversationId, elapsedMs: 7 }));
    },
    read: (read: PerplexityRead) =>
      exclusive(() => {
        calls.push(`read:${read.kind}`);
        switch (read.kind) {
          case "account":
            return account;
          case "models":
            return modelConfig;
          case "usage":
            return rateLimit;
          case "conversations":
            return (
              options.list?.(read.offset) ??
              listed([{ slug: conversationId, title: "Capital of France", mode: "copilot" }])
            );
          case "conversation":
            if (!sent && "raw" in options) return options.raw;
            return saved(sent ? (after.length > 1 ? after.shift() : after[0]) : (options.before ?? []));
        }
      }),
  };
  return { session, calls, asked: () => calls.filter((call) => call.startsWith("ask:")).length };
}

async function withDaemon(session: PerplexitySession, body: (socketPath: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "mini-edith-pplx-"));
  const socketPath = join(directory, "d.sock");
  const sessions = new NamedSessionStore({ path: join(directory, "sessions.json"), area: "perplexity" });
  const daemon = new PerplexityDaemon({ socketPath, session, sessions, sleep: async () => undefined });
  await daemon.listen();
  try {
    await body(socketPath);
  } finally {
    await daemon.close();
    await rm(directory, { recursive: true, force: true });
  }
}

const prompt = (extra: { model?: string; search?: boolean; follow?: true | string; session?: string } = {}) => ({
  kind: "prompt" as const,
  version,
  prompt: question,
  files: [],
  search: false,
  ...extra,
});

const failed = (run: Promise<unknown>): Promise<MiniEdithError> =>
  run.then(
    () => {
      throw new Error("expected a failure");
    },
    (error: unknown) => error as MiniEdithError,
  );

describe("Perplexity daemon", () => {
  test("answers a prompt with its numbered sources and binds the session", async () => {
    const { session, calls } = fakeSession();
    await withDaemon(session, async (socketPath) => {
      expect((await stat(socketPath)).mode & 0o777).toBe(socketMode);
      expect(await callPerplexity(prompt(), "prompt", { socketPath })).toMatchObject({
        answer: "Paris [1][2].",
        sources: [
          { number: 1, title: "Paris", url: "https://example.org/paris" },
          { number: 2, title: "France", url: "https://example.com/france" },
        ],
        model: "best",
        label: "Best",
        mode: "pro",
        conversation: conversationId,
        continued: false,
        session: "default",
      });
      expect(calls[0]).toBe("open:new");
      const { sessions } = await callPerplexity({ kind: "sessions", version }, "sessions", { socketPath });
      expect(sessions).toEqual([{ session: "default", conversation: conversationId, title: "Capital of France" }]);
    });
  });

  test("continues in the same conversation and waits for the new turn, not the old one", async () => {
    const first = entry({ backend_uuid: "turn-0" });
    const { session, calls } = fakeSession({
      before: [first],
      after: [[first], [first, entry({ status: "PENDING", blocks: [] })], [first, entry()]],
    });
    await withDaemon(session, async (socketPath) => {
      const reply = await callPerplexity(prompt({ follow: conversationId }), "prompt", { socketPath });
      expect(reply).toMatchObject({ continued: true, conversation: conversationId, answer: "Paris [1][2]." });
      expect(calls[0]).toBe(`open:${conversationId}`);
    });
  });

  test("never sends twice, and says where to look when the turn cannot be confirmed", async () => {
    const lost = fakeSession({ after: [[]] });
    await withDaemon(lost.session, async (socketPath) => {
      const error = await failed(callPerplexity(prompt(), "prompt", { socketPath }));
      expect(error.message).toBe(
        `Perplexity did not record the turn in ${conversationId}. The prompt was sent; ` +
          `before rerunning it, see: mini-edith perplexity read ${conversationId}`,
      );
      expect(lost.asked()).toBe(1);
    });
    const other = fakeSession({ after: [[entry({ query_str: "What is the" })]] });
    await withDaemon(other.session, async (socketPath) => {
      const error = await failed(callPerplexity(prompt(), "prompt", { socketPath }));
      expect(error.message).toContain("recorded another prompt");
      expect(other.asked()).toBe(1);
    });
  });

  test("refuses a turn that landed in another conversation", async () => {
    const { session } = fakeSession({ before: [entry()], conversation: "another-one-Ab12cd34" });
    await withDaemon(session, async (socketPath) => {
      const error = await failed(callPerplexity(prompt({ follow: conversationId }), "prompt", { socketPath }));
      expect(error.message).toContain(`The turn did not continue ${conversationId}`);
    });
  });

  test("refuses a model the plan lacks before sending", async () => {
    const { session, asked } = fakeSession();
    await withDaemon(session, async (socketPath) => {
      const error = await failed(callPerplexity(prompt({ model: "claude-opus-5.5" }), "prompt", { socketPath }));
      expect(error.code).toBe("PERPLEXITY_MODEL_UNAVAILABLE");
      expect(error.message).toEndWith("Choose one of: best, claude-sonnet-5.5. Nothing was sent.");
      expect(asked()).toBe(0);
    });
  });

  const older = entry({ backend_uuid: "turn-0" });
  const cannotContinue: [string, FakeOptions, string][] = [
    ["ran in Computer", { before: [older, entry({ mode: "ASI" })] }, "last ran in Perplexity's asi mode"],
    ["ran in Deep Research", { before: [entry({ search_mode: "RESEARCH" })] }, "last ran in Perplexity's research"],
    ["ran on a model for Computer", { before: [entry({ display_model: "pplx_asi" })] }, "last ran in Perplexity's asi"],
    [
      "ran in a mode mini-edith does not know",
      { before: [entry({ mode: "new" })] },
      "last ran in Perplexity's new mode",
    ],
    ["names no mode", { before: [entry({ mode: undefined })] }, "a turn's mode is missing"],
    ["is still answering", { before: [entry({ status: "PENDING", blocks: [] })] }, "still answering"],
    ["shows no turn", { before: [] }, "shows no earlier turn"],
    ["cannot be read", { raw: { entries: "gone" } }, "did not read as a success"],
    ["has a turn without an id", { before: [entry({ backend_uuid: null })] }, "a turn's id is missing"],
    ["names a turn twice", { before: [entry(), entry()] }, "names one turn twice"],
    ["never ends", { raw: saved([], "again") }, "too long to read whole"],
  ];
  test.each(cannotContinue)("does not continue a conversation that %s", async (_what, options, message) => {
    const { session, asked } = fakeSession(options);
    await withDaemon(session, async (socketPath) => {
      const error = await failed(callPerplexity(prompt({ follow: conversationId }), "prompt", { socketPath }));
      expect(error.message).toContain(message);
      expect(error.message).toEndWith("Nothing was sent.");
      expect(asked()).toBe(0);
    });
  });

  const first = entry({ backend_uuid: "turn-0" });
  const notTheTurn: [string, FakeOptions, string][] = [
    // The same question again: the old answer must not pass for the new one.
    ["only the old turn is there", { before: [first], after: [[first]] }, "did not record the turn"],
    ["it ran in Computer", { before: [first], after: [[first, entry({ mode: "ASI" })]] }, "its asi mode"],
    ["it is still answering", { before: [first], after: [[first, entry({ status: "PENDING" })]] }, "has not finished"],
    [
      "two turns are new",
      { before: [first], after: [[first, entry(), entry({ backend_uuid: "turn-2" })]] },
      "gained more turns than the one sent",
    ],
    ["it holds another file", { before: [first], after: [[first, entry({ attachments: ["x.txt"] })]] }, "did not name"],
    [
      "its answer has no known shape",
      { before: [first], after: [[first, entry({ blocks: [] })]] },
      "has no answer text",
    ],
  ];
  test.each(notTheTurn)("says the prompt was sent when %s", async (_what, options, message) => {
    const { session, asked } = fakeSession(options);
    await withDaemon(session, async (socketPath) => {
      const error = await failed(callPerplexity(prompt({ follow: conversationId }), "prompt", { socketPath }));
      expect(error.message).toContain(message);
      expect(error.message).toContain("The prompt was sent; before rerunning it, see: mini-edith perplexity read");
      expect(asked()).toBe(1);
    });
  });

  test("keeps the reason when a bound session's page does not open, unless its conversation is gone", async () => {
    let reason: MiniEdithError | undefined;
    const { session } = fakeSession({ open: async () => (reason ? Promise.reject(reason) : undefined) });
    await withDaemon(session, async (socketPath) => {
      await callPerplexity(prompt({ session: "work" }), "prompt", { socketPath });
      reason = new MiniEdithError("PERPLEXITY_SIGNED_OUT", "Signed out.");
      const out = await failed(callPerplexity(prompt({ session: "work", follow: true }), "prompt", { socketPath }));
      expect([out.code, out.message]).toEqual(["PERPLEXITY_SIGNED_OUT", "Signed out. Nothing was sent."]);
      reason = new MiniEdithError("NOT_FOUND", "Gone.");
      const gone = await failed(callPerplexity(prompt({ session: "work", follow: true }), "prompt", { socketPath }));
      expect(gone.message).toContain("no longer reachable");
      expect(gone.message).toEndWith("Nothing was sent.");
    });
  });

  test("ends a list that is mostly Computer tasks, and says it was cut short", async () => {
    const task = { slug: "task-Ab12cd34", title: "Task", mode: "asi" };
    const own = { slug: conversationId, title: "Own", mode: "copilot" };
    const list = async (page: (offset: number) => unknown, limit: number) => {
      const { session, calls } = fakeSession({ list: page });
      let reply: unknown;
      await withDaemon(session, async (socketPath) => {
        reply = await callPerplexity({ kind: "list", version, limit }, "list", { socketPath });
      });
      return { reply, reads: calls.length };
    };
    expect(await list(() => listed([task], true), 5)).toMatchObject({
      reply: { conversations: [], truncated: true },
      reads: 10,
    });
    const twoPages = (offset: number) => (offset === 0 ? listed([task, own], true) : listed([own]));
    expect(await list(twoPages, 5)).toMatchObject({ reply: { truncated: false }, reads: 2 });
    expect(await list(() => listed([own], true), 1)).toMatchObject({ reply: { truncated: false }, reads: 1 });
  });

  test("stopping cancels the prompts that wait", async () => {
    let release = () => {};
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const { session, asked } = fakeSession({ open: () => blocked });
    const directory = await mkdtemp(join(tmpdir(), "mini-edith-pplx-"));
    const jobs = new JobStore({ directory: join(directory, "jobs"), area: "perplexity" });
    const socketPath = join(directory, "d.sock");
    const daemon = new PerplexityDaemon({ socketPath, session, jobs, sleep: async () => undefined });
    await daemon.listen();
    try {
      const client = { socketPath };
      await perplexityJobs.submit(prompt(), client);
      const { id } = await perplexityJobs.submit(prompt(), client);
      expect((await failed(callPerplexity({ kind: "stop", version }, "stop", client))).message).toContain("--force");
      await callPerplexity({ kind: "stop", version, force: true }, "stop", client);
      expect((await jobs.load()).find((job) => job.id === id)?.state).toBe("cancelled");
      expect(asked()).toBe(0);
    } finally {
      release();
      await daemon.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("keeps an answer without sources beside --search's refusal", async () => {
    const blocks = [{ intended_usage: "ask_text", markdown_block: { answer: "Paris." } }];
    const { session } = fakeSession({ after: [[entry({ blocks })]] });
    await withDaemon(session, async (socketPath) => {
      const client = { socketPath };
      const { id } = await perplexityJobs.submit(prompt({ search: true }), client);
      const job = await perplexityJobs.wait(id, { client, pollMs: 5 });
      expect(job).toMatchObject({
        state: "failed",
        error: { code: "PERPLEXITY_NOT_GROUNDED" },
        reply: { answer: "Paris.", sources: [] },
      });
    });
  });

  test("runs one thing at a time, reads included", async () => {
    const { session, asked } = fakeSession();
    await withDaemon(session, async (socketPath) => {
      const client = { socketPath };
      const replies = await Promise.all([
        callPerplexity(prompt(), "prompt", client),
        callPerplexity({ kind: "usage", version }, "usage", client),
        callPerplexity({ kind: "list", version, limit: 5 }, "list", client),
        callPerplexity({ kind: "models", version }, "models", client),
      ]);
      expect(replies[1]).toMatchObject({ plan: "pro", usage: [{ kind: "pro search", remaining: 42 }, {}] });
      expect(asked()).toBe(1);
    });
  });

  test("reads a conversation and names a missing one", async () => {
    const { session } = fakeSession({ before: [entry()] });
    await withDaemon(session, async (socketPath) => {
      const reply = await callPerplexity({ kind: "read", version, conversation: conversationId }, "read", {
        socketPath,
      });
      expect(reply).toMatchObject({ title: "Capital of France", turns: [{ label: "Best", state: "done" }] });
    });
    const empty = fakeSession();
    await withDaemon(empty.session, async (socketPath) => {
      const missing = callPerplexity({ kind: "read", version, conversation: conversationId }, "read", { socketPath });
      expect((await failed(missing)).code).toBe("NOT_FOUND");
    });
  });
});
