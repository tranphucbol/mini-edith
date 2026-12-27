import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, stat } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { listConversationsRpc, readConversationRpc } from "@/services/gemini/batchexecute.ts";
import {
  callGemini,
  cancelGeminiJob,
  listGeminiJobs,
  readGeminiJob,
  replyBudgetMs,
  requestGemini,
  waitForGeminiJob,
} from "@/services/gemini/client.ts";
import { GeminiDaemon, type GeminiSession } from "@/services/gemini/daemon.ts";
import { geminiProtocolVersion, type GeminiRequest } from "@/services/gemini/protocol.ts";
import { GeminiSessionStore } from "@/services/gemini/sessions.ts";
import { MiniEdithError } from "@/core/errors.ts";

const fixture = (name: string): string => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");

const pong = fixture("read-pong.txt");
const fileAndSearch = fixture("read-file-and-search.txt");
const list = fixture("list.txt");

const pongConversation = "c_a100000000000002";
const searchConversation = "c_a100000000000001";
const flashMode = "56fdd199312815e2";
const flashLiteMode = "8c46e95b1a07cecc";

function envelope(rpc: string, inner: unknown): string {
  const line = JSON.stringify([["wrb.fr", rpc, JSON.stringify(inner), null, null, null, "generic"]]);
  return `)]}'\n\n${line.length}\n${line}\n`;
}

function innerOf(body: string): unknown[] {
  const line = body.split("\n").find((entry) => entry.startsWith('[["wrb.fr"'));
  return JSON.parse((JSON.parse(line!) as string[][])[0][2]) as unknown[];
}

/** The file-and-search conversation as it stood after its first turn, before the search follow-up. */
const fileTurnOnly = (() => {
  const inner = innerOf(fileAndSearch);
  return envelope(readConversationRpc, [(inner[0] as unknown[]).slice(1), ...inner.slice(1)]);
})();

interface FakeOptions {
  /** What `hNvQHb` answers before and after the turn is sent. */
  before?: string;
  after?: string;
  conversation?: string;
  modeId?: string;
  label?: string;
  open?: (conversation?: string) => Promise<void>;
  /** How many reads after the turn answer with no data, as a just-created conversation can. */
  emptyReads?: number;
}

const emptyRead = (() => {
  const line = JSON.stringify([["wrb.fr", readConversationRpc, null, null, null, null, "generic"]]);
  return `)]}'\n\n${line.length}\n${line}\n`;
})();

function fakeSession(options: FakeOptions = {}): { session: GeminiSession; calls: string[] } {
  const calls: string[] = [];
  let sent = false;
  let emptyReads = options.emptyReads ?? 0;
  const session: GeminiSession = {
    started: async () => true,
    signedIn: async () => true,
    challenged: async () => false,
    models: async () => [
      { model: "hydrogen", label: "4 Hydrogen", modeId: flashMode, available: true, selected: true },
      { model: "flash-lite", label: "3.5 Flash-Lite", modeId: flashLiteMode, available: true, selected: false },
      { model: "pro", label: "3.1 Pro", modeId: "e6fa609c3fa255c0", available: false, selected: false },
    ],
    open: async (conversation) => {
      calls.push(`open:${conversation ?? "none"}`);
      await options.open?.(conversation);
    },
    ask: async (prompt, ask) => {
      calls.push(
        `ask:${ask.model ?? "current"}:${ask.files.map((file) => `${file.name}=${file.buffer.toString()}`).join(",")}`,
      );
      sent = true;
      return {
        conversation: options.conversation ?? pongConversation,
        modeId: options.modeId ?? flashMode,
        label: options.label ?? "3.8 Flash",
        elapsedMs: 7,
      };
    },
    batchexecute: async (rpc, payload) => {
      calls.push(`rpc:${rpc}:${JSON.stringify(payload)}`);
      if (rpc === listConversationsRpc) return list;
      if (sent && emptyReads > 0) {
        emptyReads -= 1;
        return emptyRead;
      }
      return sent ? (options.after ?? pong) : (options.before ?? pong);
    },
  };
  return { session, calls };
}

async function withDaemon(
  session: GeminiSession,
  body: (context: { socketPath: string; store: GeminiSessionStore }) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "mini-edith-gemini-"));
  const socketPath = join(directory, "d.sock");
  const store = new GeminiSessionStore({ path: join(directory, "gemini-sessions.json") });
  const daemon = new GeminiDaemon({ socketPath, session, sessions: store, sleep: async () => undefined });
  await daemon.listen();
  try {
    await body({ socketPath, store });
  } finally {
    await daemon.close();
  }
}

function prompt(
  text: string,
  extra: {
    model?: string;
    files?: { name: string; data: string }[];
    search?: boolean;
    follow?: true | string;
    session?: string;
    fresh?: true;
  } = {},
) {
  return {
    kind: "prompt" as const,
    version: geminiProtocolVersion,
    prompt: text,
    files: [],
    search: false,
    ...extra,
  };
}

describe("Gemini daemon", () => {
  test("listens owner-only and reports status", async () => {
    const { session } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
      const reply = await callGemini({ kind: "status", version: geminiProtocolVersion }, "status", { socketPath });
      expect(reply).toMatchObject({
        browserOpen: true,
        signedIn: true,
        challenged: false,
        busy: false,
        pid: process.pid,
      });
    });
  });

  test("answers a fresh prompt from the recorded turn and binds the default session", async () => {
    const { session, calls } = fakeSession();
    await withDaemon(session, async ({ socketPath, store }) => {
      const reply = await callGemini(prompt("Reply with the word pong"), "prompt", { socketPath });

      expect(reply).toMatchObject({
        answer: "pong",
        sources: [],
        model: "flash",
        label: "3.8 Flash",
        modelName: "gemini-3.8-flash",
        conversation: pongConversation,
        continued: false,
        session: "default",
        files: [],
        searchRequired: false,
        elapsedMs: 7,
      });
      expect(calls[0]).toBe("open:none");
      expect(calls[1]).toBe("ask:current:");
      expect(await store.load()).toEqual(new Map([["default", pongConversation]]));
    });
  });

  test("continues a conversation, verifying the new turn, its model, and its grounding", async () => {
    const { session, calls } = fakeSession({
      before: fileTurnOnly,
      after: fileAndSearch,
      conversation: searchConversation,
      modeId: flashLiteMode,
    });
    await withDaemon(session, async ({ socketPath }) => {
      const reply = await callGemini(
        prompt("Search the web: what is the latest Node.js LTS release and when was it released? Cite sources.", {
          model: "flash-lite",
          search: true,
          follow: searchConversation,
        }),
        "prompt",
        { socketPath },
      );

      expect(reply).toMatchObject({ conversation: searchConversation, continued: true, searchRequired: true });
      expect(reply.sources).toHaveLength(7);
      expect(calls[0]).toBe(`open:${searchConversation}`);
    });
  });

  test("attaches files and checks Gemini recorded them", async () => {
    const data = Buffer.from("the secret word is zebra-42").toString("base64");
    const { session, calls } = fakeSession({
      after: fileTurnOnly,
      conversation: searchConversation,
      modeId: flashLiteMode,
    });
    await withDaemon(session, async ({ socketPath }) => {
      const reply = await callGemini(
        prompt("What is the secret word in the attached file? Answer in one line.", {
          model: "flash-lite",
          files: [{ name: "note.txt", data }],
        }),
        "prompt",
        { socketPath },
      );

      expect(reply).toMatchObject({ answer: "The secret word is zebra-42.", files: ["note.txt"] });
      expect(calls).toContain("ask:flash-lite:note.txt=the secret word is zebra-42");
    });
  });

  test("refuses a turn whose recorded mode is not the one selected", async () => {
    const { session } = fakeSession({ modeId: "e6fa609c3fa255c0" });
    await withDaemon(session, async ({ socketPath }) => {
      const error = await callGemini(prompt("Reply with the word pong", { model: "pro" }), "prompt", {
        socketPath,
      }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(MiniEdithError);
      expect((error as MiniEdithError).message).toBe(
        "turn did not use model pro. The prompt may have been sent; before rerunning it, see: " +
          `mini-edith gemini read ${pongConversation}`,
      );
    });
  });

  test("accepts a renamed mode by its id, and a mode whose id the record does not repeat by its name", async () => {
    // `3.8 Flash` became `4 Hydrogen` under the same id; the record of an older turn still says `3.8 Flash`.
    const renamed = fakeSession({ label: "4 Hydrogen" });
    await withDaemon(renamed.session, async ({ socketPath }) => {
      const reply = await callGemini(prompt("Reply with the word pong", { model: "hydrogen" }), "prompt", {
        socketPath,
      });
      expect(reply).toMatchObject({ model: "hydrogen", label: "3.8 Flash" });
    });
    const named = fakeSession({ modeId: "argon" });
    await withDaemon(named.session, async ({ socketPath }) => {
      const reply = await callGemini(prompt("Reply with the word pong", { model: "flash" }), "prompt", {
        socketPath,
      });
      expect(reply.model).toBe("flash");
    });
  });

  test("keeps the binding but refuses an ungrounded answer when search was required", async () => {
    const { session } = fakeSession();
    await withDaemon(session, async ({ socketPath, store }) => {
      const error = await callGemini(prompt("Reply with the word pong", { search: true }), "prompt", {
        socketPath,
      }).catch((caught: unknown) => caught);

      expect((error as MiniEdithError).code).toBe("GEMINI_NOT_GROUNDED");
      expect(await store.load()).toEqual(new Map([["default", pongConversation]]));
    });
  });

  test("rereads a new conversation that reads back empty at first", async () => {
    const { session, calls } = fakeSession({ emptyReads: 2 });
    await withDaemon(session, async ({ socketPath }) => {
      const reply = await callGemini(prompt("Reply with the word pong"), "prompt", { socketPath });
      expect(reply).toMatchObject({ answer: "pong", conversation: pongConversation });
      expect(calls.filter((call) => call.startsWith(`rpc:${readConversationRpc}`))).toHaveLength(3);
    });
  });

  test("reports a turn that never reached Gemini's record", async () => {
    // The page finished, but the record still ends with the turn that was there before.
    const { session } = fakeSession({ before: pong, after: pong });
    await withDaemon(session, async ({ socketPath }) => {
      const error = await callGemini(prompt("Reply with the word pong", { follow: pongConversation }), "prompt", {
        socketPath,
      }).catch((caught: unknown) => caught);

      expect((error as Error).message).toBe(
        `Gemini did not record the turn in ${pongConversation}. The prompt may have been sent; ` +
          `before rerunning it, see: mini-edith gemini read ${pongConversation}`,
      );
    });
  });

  test("refuses --continue without a binding, and names the rebind when the bound one is gone", async () => {
    const { session } = fakeSession({
      open: async (conversation) => {
        if (conversation !== undefined) throw new Error("gone");
      },
    });
    await withDaemon(session, async ({ socketPath }) => {
      const missing = await callGemini(prompt("hi", { follow: true, session: "work" }), "prompt", {
        socketPath,
      }).catch((caught: unknown) => caught);
      expect((missing as MiniEdithError).code).toBe("PRECONDITION_FAILED");
      expect((missing as Error).message).toContain('no Gemini conversation to continue in session "work"');

      await callGemini(prompt("Reply with the word pong", { session: "work" }), "prompt", { socketPath });
      const gone = await callGemini(prompt("again", { session: "work" }), "prompt", { socketPath }).catch(
        (caught: unknown) => caught,
      );
      expect((gone as Error).message).toContain(`Gemini session "work" is bound to conversation ${pongConversation}`);
      expect((gone as Error).message).toContain('mini-edith gemini prompt "<text>" --session work --new');
    });
  });

  test("lists, reads, and describes sessions with titles", async () => {
    const { session } = fakeSession({ after: fileAndSearch, before: fileAndSearch });
    await withDaemon(session, async ({ socketPath }) => {
      const listed = await callGemini({ kind: "list", version: geminiProtocolVersion, limit: 2 }, "list", {
        socketPath,
      });
      expect(listed.conversations.map((conversation) => conversation.id)).toEqual([
        "c_a100000000000001",
        "c_a100000000000003",
      ]);

      const read = await callGemini(
        { kind: "read", version: geminiProtocolVersion, conversation: searchConversation },
        "read",
        { socketPath },
      );
      expect(read.title).toBe("Searching for the Secret Word");
      expect(read.turns).toHaveLength(2);

      const sessions = await callGemini({ kind: "sessions", version: geminiProtocolVersion }, "sessions", {
        socketPath,
      });
      expect(sessions.sessions).toEqual([]);
    });
  });

  test("lists model availability", async () => {
    const { session } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      const reply = await callGemini({ kind: "models", version: geminiProtocolVersion }, "models", { socketPath });
      expect(reply.models).toEqual([
        { model: "hydrogen", label: "4 Hydrogen", available: true, selected: true },
        { model: "flash-lite", label: "3.5 Flash-Lite", available: true, selected: false },
        { model: "pro", label: "3.1 Pro", available: false, selected: false },
      ]);
    });
  });
});

describe("Gemini client", () => {
  test("gives a turn its timeout plus grace and a read a short budget", () => {
    expect(replyBudgetMs({ ...prompt("hi"), timeoutMs: 1000 })).toBeGreaterThan(1000);
    expect(replyBudgetMs({ kind: "status", version: geminiProtocolVersion })).toBeLessThan(replyBudgetMs(prompt("hi")));
  });

  test("says that a prompt whose reply never came may have been sent", async () => {
    const { session } = fakeSession({ open: () => new Promise(() => undefined) });
    await withDaemon(session, async ({ socketPath }) => {
      const error = await requestGemini(prompt("hi"), { socketPath, timeoutMs: 20 }).catch((caught: unknown) => caught);

      expect((error as Error).message).toBe(
        "The Gemini daemon did not reply within 0s. " +
          "The prompt may have been sent; look for it with `mini-edith gemini list` before sending it again.",
      );
    });
  });

  test("says so too when the connection ends, but not for a request that sends nothing", async () => {
    const socketPath = join(await mkdtemp(join(tmpdir(), "mini-edith-gemini-")), "d.sock");
    let end: (socket: Socket) => void = (socket) => socket.destroy();
    const server = createServer((socket) => socket.once("data", () => end(socket)));
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const failed = async (request: GeminiRequest): Promise<string> =>
      requestGemini(request, { socketPath }).then(
        () => "answered",
        (error: Error) => error.message,
      );
    const submit = { kind: "submit", version: geminiProtocolVersion, job: prompt("hi") } as const;
    const warning = "The prompt may have been sent; look for it with `mini-edith gemini list` before sending it again.";
    const closed = "The Gemini daemon closed the connection before replying.";
    try {
      expect(await failed(prompt("hi"))).toBe(`${closed} ${warning}`);
      expect(await failed(submit)).toBe(`${closed} ${warning}`);
      expect(await failed({ kind: "status", version: geminiProtocolVersion })).toBe(closed);
      end = (socket) => socket.write("not json\n");
      expect(await failed(submit)).toEndWith(warning);
    } finally {
      server.close();
    }
    // A broken connection, unlike a daemon that is not there, may have carried the prompt.
    const broken = new EventEmitter() as Socket;
    Object.assign(broken, { setEncoding: () => broken, destroy: () => broken });
    const reset = requestGemini(submit, { socketPath, connect: () => broken }).catch((error: Error) => error.message);
    broken.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
    expect(await reset).toBe(`read ECONNRESET. ${warning}`);
    expect(await failed(submit)).toBe("mini-edith gemini serve is not running. Start it with: mini-edith gemini serve");
  });

  test("names the missing daemon", async () => {
    const socketPath = join(await mkdtemp(join(tmpdir(), "mini-edith-gemini-")), "absent.sock");
    const error = await requestGemini({ kind: "status", version: geminiProtocolVersion }, { socketPath }).catch(
      (caught: unknown) => caught,
    );

    expect((error as MiniEdithError).code).toBe("GEMINI_NOT_RUNNING");
    expect((error as Error).message).toBe(
      "mini-edith gemini serve is not running. Start it with: mini-edith gemini serve",
    );
  });
});

describe("Gemini daemon jobs", () => {
  /** A session whose first `open` waits until released, so a job can be observed while it runs. */
  function gatedSession() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let first = true;
    const fake = fakeSession({
      open: async () => {
        if (!first) return;
        first = false;
        entered();
        await gate;
      },
    });
    return { ...fake, release, started };
  }

  const job = (id: string) => ({ kind: "job" as const, version: geminiProtocolVersion, id });
  const submit = (text: string, extra: Parameters<typeof prompt>[1] = {}) => ({
    kind: "submit" as const,
    version: geminiProtocolVersion,
    job: prompt(text, extra),
  });

  test("answers a submit before the turn finishes and queues the next behind it", async () => {
    const { session, release, started } = gatedSession();
    await withDaemon(session, async ({ socketPath }) => {
      const first = await callGemini(submit("Reply with the word pong"), "submitted", { socketPath });
      expect(first.job).toEqual(
        expect.objectContaining({ area: "gemini", kind: "prompt", session: "default", state: "queued" }),
      );
      expect(first.job.id).toMatch(/^j_[0-9a-f]{16}$/);
      await started;
      const second = await callGemini(submit("Reply with the word pong"), "submitted", { socketPath });

      const running = await callGemini(job(first.job.id), "job", { socketPath });
      expect(running.job.state).toBe("running");
      const waiting = await callGemini(job(second.job.id), "job", { socketPath });
      expect(waiting.job).toEqual(expect.objectContaining({ state: "queued", position: 2 }));
      const status = await callGemini({ kind: "status", version: geminiProtocolVersion }, "status", { socketPath });
      expect(status).toEqual(expect.objectContaining({ busy: true, queued: 1, job: first.job.id }));

      release();
      const done = await waitForGeminiJob(first.job.id, { client: { socketPath }, pollMs: 5 });
      expect(done.state).toBe("done");
      expect(done.reply).toEqual(expect.objectContaining({ kind: "prompt", answer: "pong" }));
      expect(done.request).toEqual(expect.objectContaining({ prompt: "Reply with the word pong", files: [] }));
      const listed = await listGeminiJobs(10, { socketPath });
      expect(listed.map((entry) => entry.id)).toEqual([second.job.id, first.job.id]);
    });
  });

  test("cancels a queued job but refuses a running one", async () => {
    const { session, release, started } = gatedSession();
    await withDaemon(session, async ({ socketPath }) => {
      const first = await callGemini(submit("Reply with the word pong"), "submitted", { socketPath });
      await started;
      const second = await callGemini(submit("Reply with the word pong"), "submitted", { socketPath });

      const refused = await cancelGeminiJob(first.job.id, { socketPath }).catch((error: unknown) => error);
      expect((refused as MiniEdithError).code).toBe("PRECONDITION_FAILED");
      const cancelled = await cancelGeminiJob(second.job.id, { socketPath });
      expect(cancelled.state).toBe("cancelled");

      release();
      const done = await waitForGeminiJob(first.job.id, { client: { socketPath }, pollMs: 5 });
      expect(done.state).toBe("done");
      expect((await readGeminiJob(second.job.id, { socketPath })).state).toBe("cancelled");
    });
  });

  test("refuses to stop while a turn runs unless forced, and then cancels what was queued", async () => {
    const { session, release, started } = gatedSession();
    await withDaemon(session, async ({ socketPath }) => {
      const first = await callGemini(submit("Reply with the word pong"), "submitted", { socketPath });
      await started;
      const second = await callGemini(submit("Reply with the word pong"), "submitted", { socketPath });

      const refused = await requestGemini({ kind: "stop", version: geminiProtocolVersion }, { socketPath });
      expect(refused).toEqual({
        kind: "error",
        code: "BUSY",
        message: `a turn is running (job ${first.job.id}); stop again with --force`,
      });
      expect((await readGeminiJob(second.job.id, { socketPath })).state).toBe("queued");

      const stopped = await requestGemini(
        { kind: "stop", version: geminiProtocolVersion, force: true },
        { socketPath },
      );
      expect(stopped.kind).toBe("stop");
      release();
    });
  });

  test("tells a waiting command that the prompt may have been sent when the daemon stops", async () => {
    const { session, release, started } = gatedSession();
    let waiting: Promise<unknown> | undefined;
    await withDaemon(session, async ({ socketPath }) => {
      const { job: submitted } = await callGemini(submit("Reply with the word pong"), "submitted", { socketPath });
      await started;
      const seen = new Promise<void>((resolve) => {
        waiting = waitForGeminiJob(submitted.id, {
          client: { socketPath },
          // The first wait comes after the first read, so the daemon stops between two reads.
          sleep: async () => {
            resolve();
            await Bun.sleep(20);
          },
        }).catch((error: unknown) => error);
      });
      await seen;
    });
    release();
    expect(await waiting).toMatchObject({
      code: "GEMINI_NOT_RUNNING",
      message:
        "The prompt may have been sent; look for it with `mini-edith gemini list` before sending it again. " +
        "mini-edith gemini serve is not running. Start it with: mini-edith gemini serve",
    });
  });

  test("stores a refused ungrounded answer on the failed job with its code", async () => {
    const { session } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      const { job: submitted } = await callGemini(submit("Reply with the word pong", { search: true }), "submitted", {
        socketPath,
      });
      const failed = await waitForGeminiJob(submitted.id, { client: { socketPath }, pollMs: 5 });
      expect(failed.state).toBe("failed");
      expect(failed.error?.code).toBe("GEMINI_NOT_GROUNDED");
      expect(failed.reply).toEqual(expect.objectContaining({ answer: "pong" }));
      expect(failed.conversation).toBe(pongConversation);
    });
  });
});
