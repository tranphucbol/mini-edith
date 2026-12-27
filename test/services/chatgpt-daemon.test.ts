import { readFileSync } from "node:fs";
import { mkdtemp, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { LogRecord, Logger } from "@/core/debug.ts";
import { ChatGptDaemon, socketMode, type ChatGptSession } from "@/services/chatgpt/daemon.ts";
import {
  cancelChatGptJob,
  listChatGptJobs,
  readChatGptJob,
  replyBudgetMs,
  requestChatGpt,
  submitChatGptJob,
  waitForChatGptJob,
} from "@/services/chatgpt/client.ts";
import {
  base64Bytes,
  conversationIdOf,
  decodeFrames,
  encodeFrame,
  maxFileBytes,
  maxFiles,
  maxImageBytes,
  maxTotalFileBytes,
  parseRequest,
  protocolVersion,
  type ChatGptFilePayload,
  type ImageReply,
  type ImageRequest,
  type ListReply,
  type PromptReply,
  type ReadReply,
  type SessionsReply,
  type StatusReply,
} from "@/services/chatgpt/protocol.ts";
import { ChatGptSessionStore } from "@/services/chatgpt/sessions.ts";

const fixture = readFileSync(join(import.meta.dir, "../fixtures/chatgpt-search.sse"), "utf8");
const conversationFixture: unknown = JSON.parse(
  readFileSync(join(import.meta.dir, "../fixtures/chatgpt-conversation.json"), "utf8"),
);
const listFixture: unknown = JSON.parse(
  readFileSync(join(import.meta.dir, "../fixtures/chatgpt-conversations-list.json"), "utf8"),
);

/** The conversation the recorded stream reports, and the one every fixture-based turn lands in. */
const fixtureConversation = "00000000-0000-4000-8000-000000000000";

function turn(prompt: string, raw = fixture): Awaited<ReturnType<ChatGptSession["ask"]>> {
  return { raw, searchRequested: true, prompt, files: [], elapsedMs: 5 };
}

function imageTurn(prompt: string, raw = fixture): Awaited<ReturnType<ChatGptSession["askForImage"]>> {
  return {
    raw,
    prompt,
    data: "iVBORw==",
    fileId: "file-fake",
    fileName: "generated-image.png",
    mimeType: "image/png",
    bytes: 5,
    additional: [],
    elapsedMs: 9,
  };
}

/** The recorded stream, retargeted, so one fake can land successive turns in different threads. */
function streamFor(conversation: string): string {
  return fixture.replaceAll(fixtureConversation, conversation);
}

function fakeSession(overrides: Partial<ChatGptSession> = {}): { session: ChatGptSession; calls: string[] } {
  const calls: string[] = [];
  const session: ChatGptSession = {
    started: async () => {
      calls.push("started");
      return true;
    },
    signedIn: async () => {
      calls.push("signedIn");
      return true;
    },
    challenged: async () => {
      calls.push("challenged");
      return false;
    },
    open: async (conversation) => {
      calls.push(`open:${conversation ?? "none"}`);
    },
    ask: async (prompt, options) => {
      calls.push(`ask:${prompt}`);
      return { ...turn(prompt), conversation: options.conversation };
    },
    askForImage: async (prompt, options) => {
      calls.push(`image:${prompt}`);
      return { ...imageTurn(prompt), conversation: options.conversation };
    },
    archive: async (conversation) => {
      calls.push(`archive:${conversation}`);
      return true;
    },
    // The two read methods return parsed JSON precisely so a fake can hand back a recorded fixture;
    // no Chromium is involved in any test in this file.
    listConversations: async (limit, offset) => {
      calls.push(`list:${limit}:${offset}`);
      return listFixture;
    },
    fetchConversation: async (conversation) => {
      calls.push(`fetch:${conversation}`);
      return conversationFixture;
    },
    ...overrides,
  };
  return { session, calls };
}

/** Runs a body against a listening daemon on a private socket, always closing it. */
async function withDaemon(
  session: ChatGptSession,
  body: (context: { socketPath: string; daemon: ChatGptDaemon }) => Promise<void>,
  store?: ChatGptSessionStore,
  logger?: Logger,
): Promise<void> {
  const socketPath = join(await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-")), "d.sock");
  const daemon = new ChatGptDaemon({ socketPath, session, sessions: store, logger });
  await daemon.listen();
  try {
    await body({ socketPath, daemon });
  } finally {
    await daemon.close();
  }
}

function prompt(
  text: string,
  extra: {
    archive?: boolean;
    follow?: true | string;
    session?: string;
    fresh?: true;
    files?: readonly ChatGptFilePayload[];
  } = {},
) {
  return { kind: "prompt" as const, version: protocolVersion, prompt: text, search: true, archive: false, ...extra };
}

describe("ChatGPT daemon protocol", () => {
  test("keeps a partial frame rather than treating a read boundary as a frame boundary", () => {
    const first = decodeFrames('{"kind":"stop"}\n{"kind":"sta');

    expect(first.frames).toEqual([{ kind: "stop" }]);
    expect(first.rest).toBe('{"kind":"sta');
    expect(decodeFrames(`${first.rest}tus"}\n`).frames).toEqual([{ kind: "status" }]);
  });

  test("round-trips an answer containing newlines and backticks", () => {
    const reply: PromptReply = {
      kind: "prompt",
      answer: "line one\n\n```bash\ndeno --version\n```",
      citations: [{ number: 1, url: "https://a.test/" }],
      prompt: "p",
      searchRequested: true,
      archived: false,
      continued: false,
      session: "default",
      files: [],
      elapsedMs: 1,
    };
    const decoded = decodeFrames(encodeFrame(reply));

    expect(decoded.frames).toEqual([reply]);
    expect(decoded.rest).toBe("");
  });

  test("tells a mismatched client to restart the daemon, in the daemon's own voice", () => {
    // The refusal is composed here and read only on the other side of the socket, so naming the daemon
    // "this mini-edith" told the reader their own binary was the stale one.
    expect(() => parseRequest({ ...prompt("hi"), version: protocolVersion + 1 })).toThrow(
      `The running ChatGPT daemon speaks protocol ${protocolVersion} but this mini-edith speaks ${protocolVersion + 1}. ` +
        "Restart it: mini-edith chatgpt stop && mini-edith chatgpt serve",
    );
    expect(() => parseRequest({ kind: "explode", version: protocolVersion })).toThrow("Unknown ChatGPT request");
    expect(() => parseRequest(null)).toThrow("Malformed ChatGPT request");
  });

  test("answers status and stop whatever version the client speaks", () => {
    // The refusal above prescribes `mini-edith chatgpt stop`, and gating that frame on the same check made
    // the cure unreachable: the daemon could be neither inspected nor stopped by the tool that named it.
    for (const kind of ["status", "stop"]) {
      expect(() => parseRequest({ kind, version: protocolVersion + 1 })).not.toThrow();
      expect(() => parseRequest({ kind, version: protocolVersion - 1 })).not.toThrow();
      expect(() => parseRequest({ kind })).not.toThrow();
    }
    // Every other frame still gates, so no field can be read across releases under a changed meaning.
    for (const kind of ["sessions", "list", "read", "image"]) {
      expect(() => parseRequest({ kind, version: protocolVersion + 1 })).toThrow("Restart it");
    }
  });

  test("reads a conversation id out of a ChatGPT conversation URL, leaving anything else as given", () => {
    const id = "01234567-89ab-4cde-8f01-23456789abcd";
    for (const value of [
      id,
      ` ${id} `,
      `https://chatgpt.com/c/${id}`,
      `https://chatgpt.com/c/${id}/`,
      `https://chatgpt.com/c/${id}?model=x#y`,
      `https://chat.openai.com/c/${id}`,
      `https://chatgpt.com/g/g-abc-name/c/${id}`,
    ]) {
      expect(conversationIdOf(value)).toBe(id);
    }
    expect(conversationIdOf(`https://evil.test/c/${id}`)).toBe(`https://evil.test/c/${id}`);
    expect(conversationIdOf("https://chatgpt.com/")).toBe("https://chatgpt.com/");
  });

  test("accepts a well-formed follow field and rejects a malformed one", () => {
    expect(() => parseRequest(prompt("hi", { follow: true }))).not.toThrow();
    expect(() => parseRequest(prompt("hi", { follow: "conversation-1" }))).not.toThrow();
    expect(() => parseRequest(prompt("hi"))).not.toThrow();
    expect(() => parseRequest({ ...prompt("hi"), follow: 123 })).toThrow("follow must be true or a non-empty");
    expect(() => parseRequest({ ...prompt("hi"), follow: "" })).toThrow("follow must be true or a non-empty");
  });

  test("refuses a malformed session name before it can reach the store", () => {
    // A name the pattern would refuse could never be typed again, so a binding under one is a phantom.
    expect(() => parseRequest(prompt("hi", { session: "research" }))).not.toThrow();
    expect(() => parseRequest(prompt("hi", { session: "review-2.a_b" }))).not.toThrow();
    for (const name of ["how do I ...", "Research", "", "-leading", "x".repeat(65)]) {
      expect(() => parseRequest({ ...prompt("hi"), session: name })).toThrow("Invalid ChatGPT session name");
    }
  });

  test("refuses a malformed read or list before it reaches the session", () => {
    expect(() => parseRequest({ kind: "read", version: protocolVersion, conversation: "c" })).not.toThrow();
    expect(() => parseRequest({ kind: "read", version: protocolVersion })).toThrow("read requires a conversation id");
    expect(() => parseRequest({ kind: "read", version: protocolVersion, conversation: "" })).toThrow(
      "read requires a conversation id",
    );
    expect(() => parseRequest({ kind: "list", version: protocolVersion, limit: 5, offset: 0 })).not.toThrow();
    expect(() => parseRequest({ kind: "list", version: protocolVersion, limit: 5 })).toThrow(
      "offset must be a non-negative integer",
    );
    expect(() => parseRequest({ kind: "list", version: protocolVersion, limit: -1, offset: 0 })).toThrow(
      "limit must be a non-negative integer",
    );
  });

  test("refuses a fresh field that is not the literal true", () => {
    expect(() => parseRequest(prompt("hi", { fresh: true }))).not.toThrow();
    expect(() => parseRequest({ ...prompt("hi"), fresh: false })).toThrow("fresh must be true or absent");
  });

  test("tells a protocol-7 client to restart the daemon rather than answering it", () => {
    // The version is still checked before the kind is accepted, which is what makes a stale daemon say
    // so instead of ignoring `files` and answering confidently without them — and what makes a frame
    // invented by a later release report the mismatch rather than a name it cannot recognise.
    expect(protocolVersion).toBe(8);
    expect(() => parseRequest({ kind: "prompt", version: 7, prompt: "hi", search: true, archive: false })).toThrow(
      "this mini-edith speaks 7",
    );
    expect(() => parseRequest({ kind: "invented-later", version: 9 })).toThrow("this mini-edith speaks 9");
  });

  test("accepts attached files within the limits and refuses each way one can be malformed", () => {
    const file = (name: string, bytes = 3, extra: Record<string, unknown> = {}) => ({
      name,
      data: Buffer.alloc(bytes, 97).toString("base64"),
      ...extra,
    });
    const withFiles = (files: unknown) => ({ ...prompt("hi"), files });

    expect(() => parseRequest(withFiles([file("a.txt", 3, { mimeType: "text/plain" }), file("b.md")]))).not.toThrow();
    expect(() => parseRequest(withFiles([]))).not.toThrow();
    expect(() => parseRequest(withFiles("a.txt"))).toThrow("files must be an array");
    expect(() =>
      parseRequest(withFiles(Array.from({ length: maxFiles + 1 }, (_, index) => file(`f${index}.txt`)))),
    ).toThrow(`At most ${maxFiles} files can be attached to one prompt.`);
    expect(() => parseRequest(withFiles([{ name: "a.txt" }]))).toThrow("each file needs a name and base64 data");
    for (const name of ["", " ", "../a.txt", "dir/a.txt", "dir\\a.txt", ".", ".."]) {
      expect(() => parseRequest(withFiles([file(name)]))).toThrow(`Invalid file name: ${JSON.stringify(name)}`);
    }
    expect(() => parseRequest(withFiles([file("a.txt"), file("a.txt")]))).toThrow(
      "Two attached files are named a.txt; rename one.",
    );
    expect(() => parseRequest(withFiles([file("a.txt", 3, { mimeType: 7 })]))).toThrow("Invalid MIME type for a.txt");
    expect(() => parseRequest(withFiles([file("a.txt", 0)]))).toThrow("File a.txt is empty.");
    expect(() => parseRequest(withFiles([file("a.txt", maxFileBytes + 1)]))).toThrow(
      "File a.txt is larger than 20 MB.",
    );
    const third = Math.floor(maxTotalFileBytes / 3) + 1;
    expect(() => parseRequest(withFiles([file("a.txt", third), file("b.txt", third), file("c.txt", third)]))).toThrow(
      "Attached files are larger than 50 MB together.",
    );
  });

  test("counts a base64 payload's bytes without decoding it", () => {
    for (const length of [1, 2, 3, 4, 5, 1_000]) {
      expect(base64Bytes(Buffer.alloc(length).toString("base64"))).toBe(length);
    }
  });
});

describe("ChatGPT daemon", () => {
  test("hands the attached files to the session and reports the names it attached", async () => {
    const received: string[] = [];
    const { session } = fakeSession({
      ask: async (text, options) => {
        for (const file of options.files ?? []) {
          received.push(`${file.name}:${file.mimeType}:${Buffer.from(file.data, "base64").toString()}`);
        }
        return { ...turn(text), files: (options.files ?? []).map((file) => file.name) };
      },
    });
    await withDaemon(session, async ({ socketPath }) => {
      const files = [
        { name: "secret.txt", mimeType: "text/plain", data: Buffer.from("PERIWINKLE-42").toString("base64") },
      ];
      const reply = (await requestChatGpt(prompt("the secret word?", { files }), { socketPath })) as PromptReply;

      expect(reply.files).toEqual(["secret.txt"]);
      expect(received).toEqual(["secret.txt:text/plain:PERIWINKLE-42"]);
    });
  });

  test("refuses malformed files before the session is driven", async () => {
    const { session, calls } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      const reply = await requestChatGpt(prompt("hi", { files: [{ name: "../a.txt", data: "YQ==" }] }), { socketPath });

      expect(reply).toEqual(expect.objectContaining({ kind: "error", message: 'Invalid file name: "../a.txt"' }));
      expect(calls.filter((call) => call.startsWith("ask:"))).toEqual([]);
    });
  });

  test("answers a prompt with rendered text and resolved citations", async () => {
    const { session, calls } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      const reply = (await requestChatGpt(prompt("how do I upgrade deno"), { socketPath })) as PromptReply;

      expect(reply.kind).toBe("prompt");
      expect(reply.answer).toContain("[1]");
      expect(reply.answer).not.toMatch(/[\ue200-\ue206]/u);
      expect(reply.citations).toEqual([
        {
          number: 1,
          title: "Releases · denoland/deno · GitHub",
          url: "https://github.com/denoland/deno/releases?after=v1.11.1",
          attribution: "GitHub",
        },
      ]);
      expect(reply.conversationId).toBe("00000000-0000-4000-8000-000000000000");
      expect(reply.searchRequested).toBe(true);
      expect(reply.archived).toBe(false);
      expect(reply.continued).toBe(false);
      // A fresh thread is opened before the prompt, so no earlier answer becomes hidden context.
      expect(calls).toEqual(["open:none", "ask:how do I upgrade deno"]);
    });
  });

  /** Measured December 12, 2026: the stream carried the component markup, the stored message its rendition too. */
  test("reads the stored rendition of an answer that streamed as component markup", async () => {
    const markup = 'Claim.<Cite ref="turn1search0"/> <AsyncImage query="cat"/>';
    const raw = `data: ${JSON.stringify({
      p: "",
      o: "add",
      v: {
        conversation_id: "conversation-genui",
        message: { id: "answer-1", author: { role: "assistant" }, recipient: "all", content: { parts: [markup] } },
      },
      c: 0,
    })}\n`;
    const stored = {
      id: "answer-1",
      author: { role: "assistant" },
      recipient: "all",
      content: { content_type: "text", parts: [markup] },
      metadata: {
        search_result_groups: [
          {
            entries: [
              { url: "https://a.test/", title: "A", ref_id: { turn_index: 1, ref_type: "search", ref_index: 0 } },
            ],
          },
        ],
        model_dil_v2: {
          fallbackMarkdown: 'Claim.\ue200cite\ue202turn1search0\ue201 \ue200image_group\ue202{"query":"cat"}\ue201',
          appData: {
            opGenui: {
              componentResults: {
                r: {
                  status: "resolved",
                  state: {
                    images: [
                      {
                        url: "https://a.test/cat",
                        content_url: "https://images.openai.com/static-rsc-4/cat",
                        title: "Cat",
                        image_search_query: "cat",
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      },
    };
    const { session, calls } = fakeSession({
      ask: async (text) => turn(text, raw),
      fetchConversation: async (conversation) => {
        calls.push(`fetch:${conversation}`);
        return { mapping: { node: { id: "node", message: stored } } };
      },
    });
    await withDaemon(session, async ({ socketPath }) => {
      const reply = (await requestChatGpt(prompt("cats?"), { socketPath })) as PromptReply;

      expect(calls).toContain("fetch:conversation-genui");
      expect(reply.answer).toBe("Claim.[1] ![Cat](https://images.openai.com/static-rsc-4/cat)");
      expect(reply.citations.map((citation) => citation.url)).toEqual(["https://a.test/"]);
      expect(reply.images).toEqual([
        { url: "https://images.openai.com/static-rsc-4/cat", title: "Cat", page: "https://a.test/cat", query: "cat" },
      ]);
    });
  });

  test("answers with the streamed text when the stored rendition cannot be read", async () => {
    const raw = `data: ${JSON.stringify({
      p: "",
      o: "add",
      v: {
        conversation_id: "conversation-genui",
        message: { id: "answer-1", author: { role: "assistant" }, recipient: "all", content: { parts: ["<Cite x/>"] } },
      },
      c: 0,
    })}\n`;
    const { session } = fakeSession({
      ask: async (text) => turn(text, raw),
      fetchConversation: async () => {
        throw new Error("offline");
      },
    });
    await withDaemon(session, async ({ socketPath }) => {
      const reply = (await requestChatGpt(prompt("cats?"), { socketPath })) as PromptReply;

      expect(reply.kind).toBe("prompt");
      expect(reply.answer).toBe("<Cite x/>");
    });
  });

  test("serializes concurrent prompts instead of interleaving them in one browser", async () => {
    const order: string[] = [];
    let active = 0;
    const { session } = fakeSession({
      ask: async (text) => {
        active += 1;
        order.push(`enter ${text} ${active}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1;
        order.push(`exit ${text}`);
        return turn(text);
      },
    });

    await withDaemon(session, async ({ socketPath }) => {
      const replies = await Promise.all([
        requestChatGpt(prompt("first"), { socketPath }),
        requestChatGpt(prompt("second"), { socketPath }),
      ]);

      expect(replies.map((reply) => reply.kind)).toEqual(["prompt", "prompt"]);
      expect(order.filter((entry) => entry.startsWith("enter")).every((entry) => entry.endsWith(" 1"))).toBe(true);
      expect(order).toHaveLength(4);
      expect(order[1]).toBe(order[0].replace(/^enter (\w+) 1$/, "exit $1"));
    });
  });

  test("reports whether it is signed in and idle", async () => {
    const { session } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      const reply = (await requestChatGpt({ kind: "status", version: protocolVersion }, { socketPath })) as StatusReply;

      expect(reply.kind).toBe("status");
      expect(reply.browserOpen).toBe(true);
      expect(reply.signedIn).toBe(true);
      expect(reply.busy).toBe(false);
      expect(reply.pid).toBe(process.pid);
      expect(reply.uptimeMs).toBeGreaterThanOrEqual(0);
    });
  });

  test("reports a signed-out session rather than failing the status request", async () => {
    const { session } = fakeSession({
      signedIn: async () => {
        throw new Error("no page");
      },
    });
    await withDaemon(session, async ({ socketPath }) => {
      const reply = (await requestChatGpt({ kind: "status", version: protocolVersion }, { socketPath })) as StatusReply;

      expect(reply.browserOpen).toBe(true);
      expect(reply.signedIn).toBe(false);
    });
  });

  test("distinguishes a lost window from a signed-out account, and does not ask the gone window", async () => {
    // The fault this pins: a daemon whose window had been closed answered `signedIn: false` and nothing
    // else, which reads as an ordinary sign-in problem and sent a reader to sign in rather than restart.
    const { session, calls } = fakeSession({ started: async () => false });
    await withDaemon(session, async ({ socketPath }) => {
      const reply = (await requestChatGpt({ kind: "status", version: protocolVersion }, { socketPath })) as StatusReply;

      expect(reply.browserOpen).toBe(false);
      expect(reply.signedIn).toBe(false);
      // Asking a window that is gone can only throw, and would pay the composer timeout to do it.
      expect(calls).toEqual([]);
    });
  });

  test("reports no window rather than a signed-out account when the check itself fails", async () => {
    const { session } = fakeSession({
      started: async () => {
        throw new Error("context is closed");
      },
    });
    await withDaemon(session, async ({ socketPath }) => {
      const reply = (await requestChatGpt({ kind: "status", version: protocolVersion }, { socketPath })) as StatusReply;

      expect(reply.browserOpen).toBe(false);
    });
  });

  test("acknowledges a stop request and resolves its own shutdown", async () => {
    const { session } = fakeSession();
    await withDaemon(session, async ({ socketPath, daemon }) => {
      const reply = await requestChatGpt({ kind: "stop", version: protocolVersion }, { socketPath });

      expect(reply.kind).toBe("stop");
      await expect(daemon.stopped()).resolves.toBeUndefined();
    });
  });

  test("returns a session failure as an error reply rather than as a result", async () => {
    const { session } = fakeSession({
      ask: async () => {
        throw new Error("ChatGPT did not accept the web search hint");
      },
    });
    await withDaemon(session, async ({ socketPath }) => {
      const reply = await requestChatGpt(prompt("anything"), { socketPath });

      expect(reply).toEqual({
        kind: "error",
        code: "UPSTREAM_ERROR",
        message: "ChatGPT did not accept the web search hint",
      });
    });
  });

  test("logs a failed turn, so a detached daemon's log says why a prompt failed", async () => {
    const records: LogRecord[] = [];
    const { session } = fakeSession({
      ask: async () => {
        throw new Error("The prompt was typed but ChatGPT did not accept it.");
      },
    });
    await withDaemon(
      session,
      async ({ socketPath }) => {
        await requestChatGpt(prompt("anything"), { socketPath });
      },
      undefined,
      { log: (record) => records.push(record) },
    );

    expect(records).toContainEqual({
      level: "warn",
      message: "chatgpt.turn failed",
      fields: { kind: "prompt", reason: "The prompt was typed but ChatGPT did not accept it." },
    });
  });

  test("reports a turn that streamed no assistant message", async () => {
    const { session } = fakeSession({ ask: async (text) => turn(text, "data: [DONE]\n") });
    await withDaemon(session, async ({ socketPath }) => {
      const reply = await requestChatGpt(prompt("anything"), { socketPath });

      expect(reply.kind).toBe("error");
      expect(reply).toMatchObject({
        message:
          "ChatGPT streamed no assistant message. The prompt may have been sent; " +
          "look for it with `mini-edith chatgpt list` before sending it again.",
      });
    });
  });

  test("says that a prompt whose reply never came may have been sent, but not a request that sends nothing", async () => {
    const socketPath = join(await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-")), "d.sock");
    const server = createServer((socket) => socket.once("data", () => socket.destroy()));
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const job = prompt("hi");
    const closed = "The ChatGPT daemon closed the connection before replying.";
    const warning =
      "The prompt may have been sent; look for it with `mini-edith chatgpt list` before sending it again.";
    try {
      await expect(requestChatGpt(job, { socketPath })).rejects.toThrow(`${closed} ${warning}`);
      await expect(submitChatGptJob(job, { socketPath })).rejects.toThrow(`${closed} ${warning}`);
      const status = requestChatGpt({ kind: "status", version: protocolVersion }, { socketPath });
      expect(await status.catch((error: Error) => error.message)).toBe(closed);
    } finally {
      server.close();
    }
  });

  test("archives only when asked, and never fails the answer when archiving fails", async () => {
    const attempts: string[] = [];
    const { session } = fakeSession({
      archive: async (conversation) => {
        attempts.push(conversation);
        return false;
      },
    });
    await withDaemon(session, async ({ socketPath }) => {
      const unarchived = (await requestChatGpt(prompt("a"), { socketPath })) as PromptReply;
      expect(unarchived.archived).toBe(false);
      expect(attempts).toEqual([]);

      const attempted = (await requestChatGpt(prompt("b", { archive: true }), { socketPath })) as PromptReply;
      expect(attempted.archived).toBe(false);
      expect(attempted.answer).toContain("[1]");
      expect(attempts).toEqual(["00000000-0000-4000-8000-000000000000"]);
    });
  });

  test("archives the conversation when asked and the request succeeds", async () => {
    const { session } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      const reply = (await requestChatGpt(prompt("a", { archive: true }), { socketPath })) as PromptReply;

      expect(reply.archived).toBe(true);
    });
  });

  test("fails a bare follow-up before touching the session when nothing is remembered", async () => {
    const { session, calls } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      const reply = await requestChatGpt(prompt("anything", { follow: true }), { socketPath });

      expect(reply).toEqual({
        kind: "error",
        code: "UPSTREAM_ERROR",
        message:
          'There is no ChatGPT conversation to continue in session "default" yet. ' +
          "Prompt once without --continue, or pass --continue=<id> to continue a specific one.",
      });
      expect(calls).toEqual([]);
    });
  });

  test("remembers the landed conversation for a later bare follow-up", async () => {
    const { session, calls } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      const first = (await requestChatGpt(prompt("first"), { socketPath })) as PromptReply;
      expect(first.continued).toBe(false);

      const second = (await requestChatGpt(prompt("second", { follow: true }), { socketPath })) as PromptReply;
      expect(second.continued).toBe(true);
      expect(calls).toEqual(["open:none", "ask:first", `open:${first.conversationId}`, "ask:second"]);
    });
  });

  test("an explicit follow id is opened directly, without needing a prior prompt", async () => {
    const { session, calls } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      const reply = (await requestChatGpt(prompt("hi", { follow: "conversation-explicit" }), {
        socketPath,
      })) as PromptReply;

      expect(reply.continued).toBe(true);
      expect(calls).toEqual(["open:conversation-explicit", "ask:hi"]);
    });
  });

  test("keeps the socket owner-only, because reaching it means reaching the session", async () => {
    const { session } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      expect((await stat(socketPath)).mode & 0o777).toBe(socketMode);
      expect(socketMode).toBe(0o600);
    });
  });

  test("names the command that starts a daemon that is not running", async () => {
    const socketPath = join(await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-")), "absent.sock");

    await expect(requestChatGpt({ kind: "status", version: protocolVersion }, { socketPath })).rejects.toThrow(
      "The ChatGPT daemon is not running. Start it in another terminal with: mini-edith chatgpt serve",
    );
  });
});

describe("ChatGPT named sessions", () => {
  test("keeps two interleaved sessions in their own threads", async () => {
    // The failure this whole feature exists to fix: with one remembered conversation, the third prompt
    // continued the second's thread, and nothing said so.
    const conversations = new Map([
      ["a", "conversation-a"],
      ["b", "conversation-b"],
    ]);
    const asked: string[] = [];
    const { session, calls } = fakeSession({
      ask: async (text, options) => {
        asked.push(text);
        return {
          ...turn(text, streamFor(options.conversation ?? conversations.get(text) ?? "conversation-a")),
          conversation: options.conversation,
        };
      },
    });
    await withDaemon(session, async ({ socketPath }) => {
      const first = (await requestChatGpt(prompt("a", { session: "alpha" }), { socketPath })) as PromptReply;
      const second = (await requestChatGpt(prompt("b", { session: "beta" }), { socketPath })) as PromptReply;
      const third = (await requestChatGpt(prompt("more", { session: "alpha" }), { socketPath })) as PromptReply;

      expect(first.conversationId).toBe("conversation-a");
      expect(second.conversationId).toBe("conversation-b");
      expect(third.continued).toBe(true);
      expect(third.session).toBe("alpha");
      expect(asked).toEqual(["a", "b", "more"]);
      expect(calls).toEqual(["open:none", "open:none", "open:conversation-a"]);
    });
  });

  test("leaves the unnamed default opening a new thread for every prompt", async () => {
    const { session, calls } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      const first = (await requestChatGpt(prompt("first"), { socketPath })) as PromptReply;
      const second = (await requestChatGpt(prompt("second"), { socketPath })) as PromptReply;

      expect(first.continued).toBe(false);
      expect(second.continued).toBe(false);
      expect(first.session).toBe("default");
      // Naming no session must not turn an earlier answer into hidden context for an unrelated question.
      expect(calls).toEqual(["open:none", "ask:first", "open:none", "ask:second"]);
    });
  });

  test("--new rebinds a session to a fresh thread", async () => {
    const { session, calls } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      await requestChatGpt(prompt("first", { session: "alpha" }), { socketPath });
      await requestChatGpt(prompt("second", { session: "alpha" }), { socketPath });
      const rebound = (await requestChatGpt(prompt("third", { session: "alpha", fresh: true }), {
        socketPath,
      })) as PromptReply;

      expect(rebound.continued).toBe(false);
      expect(calls.at(-2)).toBe("open:none");
    });
  });

  test("resolves a bare --continue against the named session rather than a global field", async () => {
    const { session, calls } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      await requestChatGpt(prompt("bind beta", { session: "beta" }), { socketPath });
      const reply = await requestChatGpt(prompt("continue alpha", { session: "alpha", follow: true }), { socketPath });

      // Beta is bound and alpha is not, so this fails naming alpha instead of quietly using beta's.
      expect(reply).toMatchObject({ kind: "error", message: expect.stringContaining('session "alpha"') });
      expect(calls).toEqual(["open:none", "ask:bind beta"]);
    });
  });

  test("survives a restart against the same store, and --new rebinds after one", async () => {
    const store = new ChatGptSessionStore({
      path: join(await mkdtemp(join(tmpdir(), "mini-edith-sessions-")), "s.json"),
    });
    const { session, calls } = fakeSession();

    await withDaemon(
      session,
      async ({ socketPath }) => {
        await requestChatGpt(prompt("first", { session: "alpha" }), { socketPath });
      },
      store,
    );
    // A second daemon over the same file, which is what a `stop && serve` cycle amounts to.
    await withDaemon(
      session,
      async ({ socketPath }) => {
        const reply = (await requestChatGpt(prompt("second", { session: "alpha" }), { socketPath })) as PromptReply;
        expect(reply.continued).toBe(true);
      },
      store,
    );

    expect(calls).toEqual(["open:none", "ask:first", "open:00000000-0000-4000-8000-000000000000", "ask:second"]);
    expect(await store.load()).toEqual(new Map([["alpha", "00000000-0000-4000-8000-000000000000"]]));
  });

  test("reports a dead binding as rebindable rather than silently starting a new thread", async () => {
    const store = new ChatGptSessionStore({
      path: join(await mkdtemp(join(tmpdir(), "mini-edith-sessions-")), "s.json"),
    });
    await store.save(new Map([["alpha", "conversation-deleted"]]));
    const { session } = fakeSession({
      open: async (conversation) => {
        if (conversation !== undefined) throw new Error(`ChatGPT did not land on conversation ${conversation}`);
      },
    });

    await withDaemon(
      session,
      async ({ socketPath }) => {
        const reply = await requestChatGpt(prompt("hi", { session: "alpha" }), { socketPath });

        expect(reply).toEqual({
          kind: "error",
          code: "UPSTREAM_ERROR",
          message:
            'ChatGPT session "alpha" is bound to conversation conversation-deleted, which is no longer ' +
            'reachable. Rebind it: mini-edith chatgpt prompt "<text>" --session alpha --new',
        });
      },
      store,
    );
  });

  test("lists its bindings with each thread's current title", async () => {
    const store = new ChatGptSessionStore({
      path: join(await mkdtemp(join(tmpdir(), "mini-edith-sessions-")), "s.json"),
    });
    await store.save(
      new Map([
        ["alpha", "00000000-0000-4000-8000-0000000000c1"],
        ["beta", "conversation-not-in-the-recent-list"],
      ]),
    );
    const { session } = fakeSession();

    await withDaemon(
      session,
      async ({ socketPath }) => {
        const reply = (await requestChatGpt(
          { kind: "sessions", version: protocolVersion },
          { socketPath },
        )) as SessionsReply;

        expect(reply.sessions).toEqual([
          {
            session: "alpha",
            conversation: "00000000-0000-4000-8000-0000000000c1",
            title: "Deno unstable KV flag history",
          },
          // A binding the recent list does not reach still keeps its id; only the title is missing.
          { session: "beta", conversation: "conversation-not-in-the-recent-list" },
        ]);
      },
      store,
    );
  });

  test("still lists bindings when the title lookup itself fails", async () => {
    const store = new ChatGptSessionStore({
      path: join(await mkdtemp(join(tmpdir(), "mini-edith-sessions-")), "s.json"),
    });
    await store.save(new Map([["alpha", "conversation-a"]]));
    const { session } = fakeSession({
      listConversations: async () => {
        throw new Error("the page is busy");
      },
    });

    await withDaemon(
      session,
      async ({ socketPath }) => {
        const reply = (await requestChatGpt(
          { kind: "sessions", version: protocolVersion },
          { socketPath },
        )) as SessionsReply;

        expect(reply.sessions).toEqual([{ session: "alpha", conversation: "conversation-a" }]);
      },
      store,
    );
  });
});

describe("ChatGPT image requests", () => {
  function image(
    text: string,
    extra: { archive?: boolean; follow?: true | string; session?: string; timeoutMs?: number } = {},
  ) {
    return { kind: "image" as const, version: protocolVersion, prompt: text, archive: false, ...extra };
  }

  test("refuses an image request carrying no prompt before it reaches the session", () => {
    expect(() => parseRequest({ kind: "image", version: protocolVersion, archive: false })).toThrow(
      "Malformed ChatGPT request: image requires the prompt text.",
    );
    expect(() => parseRequest({ kind: "image", version: protocolVersion, prompt: "   ", archive: false })).toThrow(
      "Malformed ChatGPT request: image requires the prompt text.",
    );
  });

  test("accepts a session and a follow id on an image request, as a prompt does", () => {
    expect(() =>
      parseRequest({ kind: "image", version: protocolVersion, prompt: "a crane", archive: false, session: "art" }),
    ).not.toThrow();
    expect(() =>
      parseRequest({ kind: "image", version: protocolVersion, prompt: "a crane", archive: false, session: "../art" }),
    ).toThrow(/session name/);
  });

  test("returns the file and the thread it landed in, and never the answer shape", async () => {
    const { session, calls } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      const reply = (await requestChatGpt(image("a red crane"), { socketPath })) as ImageReply;

      expect(reply.kind).toBe("image");
      expect(reply.fileName).toBe("generated-image.png");
      expect(reply.mimeType).toBe("image/png");
      expect(reply.bytes).toBe(5);
      expect(reply.data).toBe("iVBORw==");
      expect(reply.conversationId).toBe(fixtureConversation);
      expect(reply.archived).toBe(false);
      expect(reply.continued).toBe(false);
      expect(calls).toEqual(["open:none", "image:a red crane"]);
    });
  });

  test("carries the byte ceiling and the stream reader the browser cannot build for itself", async () => {
    let seen: { maxBytes: number; conversation?: string; assistant?: string } | undefined;
    const { session } = fakeSession({
      askForImage: async (text, options) => {
        seen = {
          maxBytes: options.maxBytes,
          conversation: options.stream.conversation(fixture),
          assistant: options.stream.assistantText(fixture),
        };
        return imageTurn(text);
      },
    });
    await withDaemon(session, async ({ socketPath }) => {
      await requestChatGpt(image("a crane"), { socketPath });
    });

    expect(seen?.maxBytes).toBe(maxImageBytes);
    // The reader is the real one from `delta.ts`: it reconstructs the stream rather than scanning it.
    expect(seen?.conversation).toBe(fixtureConversation);
    expect(seen?.assistant).toContain("Deno");
  });

  test("archives the image thread only when asked, and never fails the image when archiving fails", async () => {
    const attempted: string[] = [];
    const { session, calls } = fakeSession({
      archive: async (conversation) => {
        attempted.push(conversation);
        return false;
      },
    });
    await withDaemon(session, async ({ socketPath }) => {
      const quiet = (await requestChatGpt(image("a crane"), { socketPath })) as ImageReply;
      expect(quiet.archived).toBe(false);
      expect(attempted).toEqual([]);

      const asked = (await requestChatGpt(image("a crane", { archive: true }), { socketPath })) as ImageReply;
      expect(asked.kind).toBe("image");
      // The image is already on this side of the socket; losing the archive costs sidebar tidiness.
      expect(asked.archived).toBe(false);
      expect(attempted).toEqual([fixtureConversation]);
      expect(calls).not.toContain("ask:a crane");
    });
  });

  test("remembers the image thread, so a later prompt continues it", async () => {
    const { session, calls } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      await requestChatGpt(image("a crane"), { socketPath });
      await requestChatGpt(prompt("make it bluer", { follow: true }), { socketPath });
      expect(calls).toEqual(["open:none", "image:a crane", `open:${fixtureConversation}`, "ask:make it bluer"]);
    });
  });

  test("queues behind a prompt, while a read still overtakes both", async () => {
    // An image drives the same composer as a prompt, so it belongs in the same queue; a read needs only
    // the page, which is why it is the one request that does not wait.
    const order: string[] = [];
    let releasePrompt: (() => void) | undefined;
    const { session } = fakeSession({
      ask: async (text) => {
        order.push("prompt started");
        await new Promise<void>((resolve) => {
          releasePrompt = resolve;
        });
        order.push("prompt finished");
        return turn(text);
      },
      askForImage: async (text) => {
        order.push("image started");
        return imageTurn(text);
      },
    });

    await withDaemon(session, async ({ socketPath }) => {
      const answering = requestChatGpt(prompt("slow"), { socketPath });
      while (releasePrompt === undefined) await new Promise((resolve) => setTimeout(resolve, 5));

      const drawing = requestChatGpt(image("a crane"), { socketPath });
      await requestChatGpt({ kind: "read", version: protocolVersion, conversation: "c1" }, { socketPath });
      order.push("read answered");

      releasePrompt();
      await Promise.all([answering, drawing]);
      expect(order).toEqual(["prompt started", "read answered", "prompt finished", "image started"]);
    });
  });

  test("returns a refusal as an error reply rather than as an image", async () => {
    const { session } = fakeSession({
      askForImage: async () => {
        throw new Error("ChatGPT answered without generating an image: I can't create that image.");
      },
    });
    await withDaemon(session, async ({ socketPath }) => {
      const reply = await requestChatGpt(image("something refused"), { socketPath });
      expect(reply.kind).toBe("error");
      expect(reply.kind === "error" && reply.message).toContain("I can't create that image.");
    });
  });
});

describe("ChatGPT conversation reads", () => {
  test("names recent conversations", async () => {
    const { session, calls } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      const reply = (await requestChatGpt(
        { kind: "list", version: protocolVersion, limit: 3, offset: 0 },
        { socketPath },
      )) as ListReply;

      expect(reply.conversations.map((conversation) => conversation.title)).toEqual([
        "Deno unstable KV flag history",
        "Archived: Bun test runner flags",
        "(untitled)",
      ]);
      expect(calls).toEqual(["list:3:0"]);
    });
  });

  test("reads a conversation mini-edith never created, with its citations resolved", async () => {
    const { session, calls } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      const reply = (await requestChatGpt(
        { kind: "read", version: protocolVersion, conversation: "00000000-0000-4000-8000-0000000000c1" },
        { socketPath },
      )) as ReadReply;

      expect(reply.title).toBe("Deno unstable KV flag history");
      expect(reply.turns.map((entry) => entry.role)).toEqual(["user", "assistant"]);
      expect(reply.turns[1].text).toContain("[1]");
      expect(JSON.stringify(reply)).not.toMatch(/[\ue200-\ue206]/u);
      expect(calls).toEqual(["fetch:00000000-0000-4000-8000-0000000000c1"]);
    });
  });

  test("answers a read while a prompt is still streaming, rather than queueing behind it", async () => {
    // A transcript read needs the page but not the composer, so waiting out a five-minute answer would
    // be gratuitous. This is the property that makes reads useful during a long turn.
    const order: string[] = [];
    let releasePrompt: (() => void) | undefined;
    const { session } = fakeSession({
      ask: async (text) => {
        order.push("prompt started");
        await new Promise<void>((resolve) => {
          releasePrompt = resolve;
        });
        order.push("prompt finished");
        return turn(text);
      },
    });

    await withDaemon(session, async ({ socketPath }) => {
      const answering = requestChatGpt(prompt("slow"), { socketPath });
      // Waits for the turn to be genuinely in flight, so the read is not merely winning a race.
      while (releasePrompt === undefined) await new Promise((resolve) => setTimeout(resolve, 5));

      const read = (await requestChatGpt(
        { kind: "read", version: protocolVersion, conversation: "c1" },
        { socketPath },
      )) as ReadReply;
      order.push("read answered");
      expect(read.kind).toBe("read");

      releasePrompt();
      await answering;
      expect(order).toEqual(["prompt started", "read answered", "prompt finished"]);
    });
  });

  test("reports an unreadable conversation as an error naming the list command", async () => {
    const { session } = fakeSession({ fetchConversation: async () => ({}) });
    await withDaemon(session, async ({ socketPath }) => {
      const reply = await requestChatGpt(
        { kind: "read", version: protocolVersion, conversation: "gone" },
        { socketPath },
      );

      expect(reply).toMatchObject({ kind: "error", message: expect.stringContaining("mini-edith chatgpt list") });
    });
  });
});

describe("ChatGPT daemon reachability", () => {
  test("names the command that starts a daemon nothing is listening for", async () => {
    const socketPath = join(await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-")), "absent.sock");

    await expect(requestChatGpt({ kind: "status", version: protocolVersion }, { socketPath })).rejects.toThrow(
      "The ChatGPT daemon is not running. Start it in another terminal with: mini-edith chatgpt serve",
    );
  });
});

describe("ChatGPT client reply budget", () => {
  test("waits out a whole image turn rather than the short state reply", () => {
    const request: ImageRequest = { kind: "image", version: protocolVersion, prompt: "a crane", archive: false };

    expect(replyBudgetMs(request)).toBe(330_000);
    expect(replyBudgetMs({ ...request, timeoutMs: 60_000 })).toBe(90_000);
  });

  test("gives a prompt turn the same allowance", () => {
    expect(replyBudgetMs(prompt("anything"))).toBe(330_000);
    expect(replyBudgetMs({ ...prompt("anything"), timeoutMs: 45_000 })).toBe(75_000);
  });

  test("holds every state request to ten seconds", () => {
    expect(replyBudgetMs({ kind: "status", version: protocolVersion })).toBe(10_000);
    expect(replyBudgetMs({ kind: "stop", version: protocolVersion })).toBe(10_000);
    expect(replyBudgetMs({ kind: "sessions", version: protocolVersion })).toBe(10_000);
  });

  test("lets an explicit budget override the request's own", () => {
    expect(replyBudgetMs(prompt("anything"), 1_000)).toBe(1_000);
    expect(replyBudgetMs({ kind: "status", version: protocolVersion }, 1_000)).toBe(1_000);
  });
});

describe("ChatGPT daemon jobs", () => {
  function gated(): { session: ChatGptSession; release: () => void; calls: string[] } {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { session, calls } = fakeSession({
      ask: async (text, options) => {
        calls.push(`ask:${text}`);
        await gate;
        return { ...turn(text), conversation: options.conversation };
      },
    });
    return { session, release, calls };
  }

  test("answers a submit before the turn ends, and the job then carries the reply", async () => {
    const { session, release } = gated();
    await withDaemon(session, async ({ socketPath }) => {
      const first = await submitChatGptJob(prompt("one"), { socketPath });
      const second = await submitChatGptJob(prompt("two"), { socketPath });
      expect(first.state).toBe("queued");
      expect(first.id).toMatch(/^j_[0-9a-f]{16}$/);
      expect((await readChatGptJob(second.id, { socketPath })).job.position).toBe(2);

      const status = (await requestChatGpt(
        { kind: "status", version: protocolVersion },
        { socketPath },
      )) as StatusReply;
      expect(status.queued).toBe(1);
      expect(status.job).toBe(first.id);

      release();
      const done = await waitForChatGptJob(first.id, { client: { socketPath }, pollMs: 5 });
      expect(done.state).toBe("done");
      expect((done.reply as PromptReply).prompt).toBe("one");
      expect((await listChatGptJobs(10, { socketPath })).map((job) => job.id)).toEqual([second.id, first.id]);
    });
  });

  test("cancels a queued job but refuses the running one", async () => {
    const { session, release } = gated();
    await withDaemon(session, async ({ socketPath }) => {
      const running = await submitChatGptJob(prompt("one"), { socketPath });
      const queued = await submitChatGptJob(prompt("two"), { socketPath });
      expect((await cancelChatGptJob(queued.id, { socketPath })).state).toBe("cancelled");
      await expect(cancelChatGptJob(running.id, { socketPath })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });
      release();
      expect((await waitForChatGptJob(running.id, { client: { socketPath }, pollMs: 5 })).state).toBe("done");
    });
  });

  test("refuses to stop while a turn runs unless forced, and cancels what was queued", async () => {
    const { session, release } = gated();
    await withDaemon(session, async ({ socketPath }) => {
      const running = await submitChatGptJob(prompt("one"), { socketPath });
      await submitChatGptJob(prompt("two"), { socketPath });
      await waitForJobState(socketPath, running.id, "running");
      expect(await requestChatGpt({ kind: "status", version: protocolVersion }, { socketPath })).toMatchObject({
        queued: 1,
        job: running.id,
      });
      const refused = await requestChatGpt({ kind: "stop", version: protocolVersion }, { socketPath });
      expect(refused).toMatchObject({ kind: "error", code: "BUSY" });
      expect(refused.kind === "error" && refused.message).toContain(`a turn is running (job ${running.id})`);

      const forced = await requestChatGpt({ kind: "stop", version: protocolVersion, force: true }, { socketPath });
      expect(forced.kind).toBe("stop");
      release();
    });
  });

  test("stores a generated image beside the job and returns its bytes only on request", async () => {
    const { session } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      const job = await submitChatGptJob(
        { kind: "image", version: protocolVersion, prompt: "a crane", archive: false },
        { socketPath },
      );
      const done = await waitForChatGptJob(job.id, { client: { socketPath }, pollMs: 5 });
      expect(done.kind).toBe("image");
      expect(done.state).toBe("done");
      expect((await readChatGptJob(job.id, { socketPath })).imageData).toBeUndefined();
      expect((await readChatGptJob(job.id, { socketPath, image: true })).imageData).toBe("iVBORw==");
    });
  });

  test("still answers the old blocking prompt kind", async () => {
    const { session } = fakeSession();
    await withDaemon(session, async ({ socketPath }) => {
      const reply = (await requestChatGpt(prompt("old client"), { socketPath })) as PromptReply;
      expect(reply.kind).toBe("prompt");
      expect(reply.prompt).toBe("old client");
    });
  });

  async function waitForJobState(socketPath: string, id: string, state: string): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if ((await readChatGptJob(id, { socketPath })).job.state === state) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`job ${id} never reached ${state}`);
  }
});
