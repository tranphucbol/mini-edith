import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { runApplication } from "@/cli/application.ts";
import { mimeTypeFor, readAttachments } from "@/cli/commands/chatgpt.ts";
import { toolRegistry } from "@/cli/registry.ts";
import {
  chatgptImportTarget,
  chromiumImportSupported,
  unsupportedPlatformMessage,
} from "@/core/session/chromium-profile.ts";
import { profileLockDirectory } from "@/core/session/lock.ts";
import { ChatGptDaemon, type ChatGptSession } from "@/services/chatgpt/daemon.ts";
import { encodeFrame } from "@/services/chatgpt/protocol.ts";
import { ChatGptSessionStore } from "@/services/chatgpt/sessions.ts";
import { dependencies, testConfig } from "./harness.ts";

/**
 * The ChatGPT area talks to a daemon over a unix socket rather than to a transport, so these tests run a
 * real daemon over a real socket with a fake session. That covers the adapters, the client, and the
 * rendering contract without launching Chromium; `serve` is exercised only for the validation it does
 * before it would open a browser.
 */

const sentinel = "\ue200cite\ue202turn0search0\ue201";
const answerText = `Answer text ${sentinel}`;

const fixtures = join(import.meta.dir, "../fixtures");
const conversationFixture: unknown = JSON.parse(readFileSync(join(fixtures, "chatgpt-conversation.json"), "utf8"));
const listFixture: unknown = JSON.parse(readFileSync(join(fixtures, "chatgpt-conversations-list.json"), "utf8"));

function turnStream(conversation?: string): string {
  const message = {
    id: "message-1",
    author: { role: "assistant" },
    recipient: "all",
    status: "finished_successfully",
    content: { content_type: "text", parts: [answerText] },
    metadata: {
      content_references: [
        {
          matched_text: sentinel,
          start_idx: answerText.indexOf(sentinel),
          end_idx: answerText.length,
          type: "grouped_webpages",
          items: [{ title: "Example page", url: "https://example.test/a", attribution: "Example" }],
        },
      ],
    },
  };
  const lines = ["event: delta", `data: ${JSON.stringify({ p: "", o: "add", v: { message } })}`, ""];
  if (conversation) {
    lines.push(`data: ${JSON.stringify({ type: "conversation_detail_metadata", conversation_id: conversation })}`, "");
  }
  lines.push("data: [DONE]", "");
  return lines.join("\n");
}

/** A real PNG header, so a written file can be asserted byte for byte rather than merely by length. */
const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
const imageData = imageBytes.toString("base64");

function fakeSession(
  raw: string,
  overrides: Partial<ChatGptSession> = {},
): { session: ChatGptSession; calls: string[] } {
  const calls: string[] = [];
  const session: ChatGptSession = {
    started: async () => true,
    signedIn: async () => {
      calls.push("signedIn");
      return true;
    },
    challenged: async () => false,
    open: async (conversation) => {
      calls.push(`open:${conversation ?? "none"}`);
    },
    ask: async (prompt, options) => {
      calls.push(`ask:${prompt}:search=${options.search}:timeout=${options.timeoutMs ?? 0}`);
      for (const file of options.files ?? []) {
        calls.push(`file:${file.name}:${file.mimeType ?? "none"}:${Buffer.from(file.data, "base64").toString()}`);
      }
      return {
        raw,
        searchRequested: options.search,
        prompt,
        conversation: options.conversation,
        files: (options.files ?? []).map((file) => file.name),
        elapsedMs: 7,
      };
    },
    askForImage: async (prompt, options) => {
      calls.push(`image:${prompt}:timeout=${options.timeoutMs ?? 0}:max=${options.maxBytes}`);
      return {
        raw,
        prompt,
        conversation: options.conversation,
        data: imageData,
        fileId: "file-abc",
        fileName: "generated-image.png",
        mimeType: "image/png",
        bytes: imageBytes.length,
        width: 1024,
        height: 1024,
        additional: [],
        elapsedMs: 39_000,
      };
    },
    archive: async (conversation) => {
      calls.push(`archive:${conversation}`);
      return true;
    },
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

/** Runs `body` against a listening daemon, always closing it so no socket or handle outlives the test. */
async function withDaemon(
  session: ChatGptSession,
  body: (socketPath: string, daemon: ChatGptDaemon) => Promise<void>,
  sessions?: ChatGptSessionStore,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-cli-"));
  const socketPath = join(root, "chatgpt.sock");
  const daemon = new ChatGptDaemon({ socketPath, session, sessions });
  await daemon.listen();
  try {
    await body(socketPath, daemon);
  } finally {
    await daemon.close();
  }
}

/** A store on a private path, so a restart test reads back what the previous daemon wrote. */
async function sessionStore(): Promise<ChatGptSessionStore> {
  const root = await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-cli-sessions-"));
  return new ChatGptSessionStore({ path: join(root, "chatgpt-sessions.json") });
}

function atSocket(socketPath: string): { loadConfig: () => typeof testConfig } {
  return { loadConfig: () => ({ ...testConfig, chatgptSocket: socketPath }) };
}

/** A path inside a fresh directory, so the socket is guaranteed absent rather than merely unlikely. */
async function absentSocket(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-absent-")), "chatgpt.sock");
}

/** Above every allocatable pid, so a signal sent here is ESRCH and can never reach a real process. */
const unusedPid = 1_073_741_823;

const staleRefusal = "The running ChatGPT daemon speaks protocol 3 but this mini-edith speaks 5.";

/**
 * A daemon that gates every frame on the protocol version. The real daemon cannot refuse a stop, so the
 * socket such a one presents is served directly rather than by running one.
 */
async function withRefusingDaemon(body: (socketPath: string) => Promise<void>): Promise<void> {
  const socketPath = join(await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-stale-")), "chatgpt.sock");
  const server = createServer((socket: Socket) => {
    socket.on("data", () => socket.write(encodeFrame({ kind: "error", message: staleRefusal })));
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  try {
    await body(socketPath);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** A profile whose lock names `pid`, or one with no lock at all when none is given. */
async function heldProfile(pid?: number): Promise<string> {
  const profile = join(await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-profile-")), "chatgpt-browser");
  if (pid === undefined) return profile;
  const lockDirectory = profileLockDirectory(profile);
  await mkdir(lockDirectory, { recursive: true });
  await writeFile(join(lockDirectory, "owner.json"), JSON.stringify({ pid, at: Date.now() }));
  return profile;
}

describe("ChatGPT command validation", () => {
  test("rejects a prompt with no text before contacting the daemon", async () => {
    await expect(runApplication(["chatgpt", "prompt"], dependencies())).rejects.toThrow(
      "ChatGPT prompt requires the prompt text",
    );
  });

  test("rejects an unknown option", async () => {
    await expect(runApplication(["chatgpt", "prompt", "hi", "--bogus"], dependencies())).rejects.toThrow(
      "Unknown option(s): --bogus",
    );
  });

  test("rejects a value on either switch", async () => {
    for (const option of ["no-search", "archive"]) {
      await expect(runApplication(["chatgpt", "prompt", "hi", `--${option}=yes`], dependencies())).rejects.toThrow(
        `ChatGPT prompt --${option} accepts no value`,
      );
    }
  });

  test("rejects a timeout outside the accepted range", async () => {
    await expect(runApplication(["chatgpt", "prompt", "hi", "--timeout", "3601"], dependencies())).rejects.toThrow(
      "--timeout must be an integer between 1 and 3600",
    );
  });

  test("rejects arguments on the commands that take none, before reaching the daemon", async () => {
    for (const command of ["serve", "status", "stop", "list", "sessions"]) {
      await expect(runApplication(["chatgpt", command, "extra"], dependencies())).rejects.toThrow(
        `ChatGPT ${command} accepts no arguments`,
      );
    }
  });

  test("names an unknown command", async () => {
    await expect(runApplication(["chatgpt", "bogus"], dependencies())).rejects.toThrow(
      "Unknown ChatGPT command: bogus",
    );
  });

  test("refuses the image options it cannot honour before contacting the daemon", async () => {
    const socket = await absentSocket();
    const file = join(await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-images-")), "taken");
    await writeFile(file, "");
    for (const [args, message] of [
      [["prompt", "hi", "--force"], "ChatGPT prompt --force needs --images <dir>"],
      [["prompt", "hi", "--images", file], `--images ${file} is not a directory`],
      [
        ["prompt", "hi", "--async", "--images", "out"],
        "ChatGPT prompt --async saves no images; save them later with: mini-edith chatgpt job <id> --images <dir>",
      ],
      [["read", "abc", "--force"], "--force needs --images <dir>"],
      [
        ["job", "j_0123456789abcdef", "--out", "a.png", "--images", "out"],
        "--out writes an image job's file and --images",
      ],
    ] as const) {
      await expect(runApplication(["chatgpt", ...args], dependencies(atSocket(socket)))).rejects.toThrow(message);
    }
  });
});

describe("ChatGPT daemon reachability", () => {
  test("tells the user to start the daemon when the socket is absent", async () => {
    await expect(
      runApplication(["chatgpt", "prompt", "hi"], dependencies(atSocket(await absentSocket()))),
    ).rejects.toThrow("The ChatGPT daemon is not running. Start it in another terminal with: mini-edith chatgpt serve");
  });

  test("reports a stopped daemon as a result rather than an error", async () => {
    let rendered: unknown;
    await runApplication(
      ["chatgpt", "status"],
      dependencies({
        ...atSocket(await absentSocket()),
        renderOutput: (value) => void (rendered = value),
      }),
    );
    expect(rendered).toEqual({
      running: false,
      browserOpen: false,
      signedIn: false,
      challenged: false,
      busy: false,
      queued: 0,
      job: "",
      pid: "",
      uptimeSeconds: "",
    });
  });

  test("prints the reason a stop could not be delivered without failing", async () => {
    const lines: string[] = [];
    await runApplication(
      ["chatgpt", "stop"],
      dependencies({ ...atSocket(await absentSocket()), writeLine: (line) => lines.push(line) }),
    );
    expect(lines).toEqual([
      "The ChatGPT daemon is not running. Start it in another terminal with: mini-edith chatgpt serve",
    ]);
  });
});

describe("ChatGPT stop against a daemon that refuses the frame", () => {
  test("carries the refusal through and stops the process the profile lock names", async () => {
    // Every instruction mini-edith prints for a broken session ends in `mini-edith chatgpt stop`, so a daemon
    // that says no must not survive the command. One that checks every frame's version refuses the
    // stop frame for the same reason it refuses everything else, which would leave the user holding a
    // remedy the daemon itself had just prescribed and would not accept.
    await withRefusingDaemon(async (socketPath) => {
      const profile = await heldProfile(unusedPid);
      const lines: string[] = [];
      await runApplication(
        ["chatgpt", "stop"],
        dependencies({
          loadConfig: () => ({ ...testConfig, chatgptSocket: socketPath, chatgptProfile: profile }),
          writeLine: (line) => lines.push(line),
        }),
      );
      expect(lines).toEqual([staleRefusal, `Its process (pid ${unusedPid}) is already gone.`]);
    });
  });

  test("says the process could not be identified when the lock names nobody", async () => {
    await withRefusingDaemon(async (socketPath) => {
      const profile = await heldProfile();
      const lines: string[] = [];
      await runApplication(
        ["chatgpt", "stop"],
        dependencies({
          loadConfig: () => ({ ...testConfig, chatgptSocket: socketPath, chatgptProfile: profile }),
          writeLine: (line) => lines.push(line),
        }),
      );
      expect(lines).toEqual([
        staleRefusal,
        'Its process could not be identified. Find it with: ps ax | grep "mini-edith.* chatgpt serve"',
      ]);
    });
  });
});

describe("ChatGPT prompt against a running daemon", () => {
  test("renders the answer with numbered markers and a sources block", async () => {
    const { session, calls } = fakeSession(turnStream());
    await withDaemon(session, async (socketPath) => {
      let rendered: unknown;
      await runApplication(
        ["chatgpt", "prompt", "how", "do", "I", "ask"],
        dependencies({ ...atSocket(socketPath), renderOutput: (value) => void (rendered = value) }),
      );
      expect(rendered).toBe("Answer text [1]\n\nSources:\n[1] Example — Example page\n    https://example.test/a");
      // The unquoted words arrive as separate positionals, so the adapter has to rejoin them.
      expect(calls).toEqual(["open:none", "ask:how do I ask:search=true:timeout=300000"]);
    });
  });

  test("searches by default and only skips it when asked", async () => {
    const { session, calls } = fakeSession(turnStream());
    await withDaemon(session, async (socketPath) => {
      await runApplication(
        ["chatgpt", "prompt", "hi", "--no-search", "--timeout", "30"],
        dependencies({ ...atSocket(socketPath), renderOutput: () => undefined }),
      );
      expect(calls).toEqual(["open:none", "ask:hi:search=false:timeout=30000"]);
    });
  });

  test("archives only when the flag is given", async () => {
    const { session, calls } = fakeSession(turnStream("conversation-9"));
    await withDaemon(session, async (socketPath) => {
      await runApplication(
        ["chatgpt", "prompt", "hi"],
        dependencies({ ...atSocket(socketPath), renderOutput: () => undefined }),
      );
      expect(calls.some((call) => call.startsWith("archive:"))).toBe(false);
      await runApplication(
        ["chatgpt", "prompt", "hi", "--archive"],
        dependencies({ ...atSocket(socketPath), renderOutput: () => undefined }),
      );
      expect(calls).toContain("archive:conversation-9");
    });
  });

  test("returns the structured record under --json", async () => {
    const { session } = fakeSession(turnStream("conversation-9"));
    await withDaemon(session, async (socketPath) => {
      let rendered: unknown;
      let asJson = false;
      await runApplication(
        ["chatgpt", "prompt", "hi", "--json"],
        dependencies({
          ...atSocket(socketPath),
          renderOutput: (value, json) => {
            rendered = value;
            asJson = json;
          },
        }),
      );
      expect(asJson).toBe(true);
      expect(rendered).toEqual({
        job: expect.stringMatching(/^j_[0-9a-f]{16}$/),
        prompt: "hi",
        answer: "Answer text [1]",
        citations: [{ number: 1, title: "Example page", url: "https://example.test/a", attribution: "Example" }],
        images: [],
        conversationId: "conversation-9",
        searchRequested: true,
        archived: false,
        continued: false,
        session: "default",
        files: [],
        elapsedMs: 7,
      });
    });
  });

  test("surfaces a session failure as a command failure", async () => {
    const { session } = fakeSession(turnStream(), {
      ask: async () => {
        throw new Error("ChatGPT did not stream a response within 30s");
      },
    });
    await withDaemon(session, async (socketPath) => {
      await expect(runApplication(["chatgpt", "prompt", "hi"], dependencies(atSocket(socketPath)))).rejects.toThrow(
        "ChatGPT did not stream a response within 30s",
      );
    });
  });
});

describe("ChatGPT file attachments", () => {
  async function folder(files: Record<string, string>): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-files-"));
    for (const [name, content] of Object.entries(files)) {
      await mkdir(join(directory, name, ".."), { recursive: true });
      await writeFile(join(directory, name), content);
    }
    return directory;
  }

  test("reads each file relative to the working directory, with its MIME type and base64 bytes", async () => {
    const directory = await folder({ "notes.md": "# Notes", "data/rows.csv": "a,b\n1,2" });

    expect(await readAttachments(directory, ["notes.md", "data/rows.csv"])).toEqual([
      { name: "notes.md", mimeType: "text/markdown", data: Buffer.from("# Notes").toString("base64") },
      { name: "rows.csv", mimeType: "text/csv", data: Buffer.from("a,b\n1,2").toString("base64") },
    ]);
    expect(await readAttachments(directory, [])).toEqual([]);
  });

  test("names a type by its extension, and an unknown one as bytes", () => {
    expect(mimeTypeFor("transcript.TXT")).toBe("text/plain");
    expect(mimeTypeFor("report.pdf")).toBe("application/pdf");
    expect(mimeTypeFor("Makefile")).toBe("application/octet-stream");
  });

  test("refuses a missing, empty, directory, oversized, duplicate, or surplus file before anything is sent", async () => {
    const directory = await folder({ "a.txt": "a", "empty.txt": "", "sub/a.txt": "b", "big.bin": "" });
    await truncate(join(directory, "big.bin"), 20 * 1024 * 1024 + 1);

    await expect(readAttachments(directory, ["missing.txt"])).rejects.toThrow(
      "--file missing.txt is not a readable file",
    );
    await expect(readAttachments(directory, ["sub"])).rejects.toThrow("--file sub is not a readable file");
    await expect(readAttachments(directory, ["empty.txt"])).rejects.toThrow("--file empty.txt is empty");
    await expect(readAttachments(directory, ["big.bin"])).rejects.toThrow("--file big.bin is larger than 20 MB");
    await expect(readAttachments(directory, ["a.txt", "sub/a.txt"])).rejects.toThrow(
      "Two attached files are named a.txt; rename one",
    );
    await expect(
      readAttachments(
        directory,
        Array.from({ length: 21 }, () => "a.txt"),
      ),
    ).rejects.toThrow("At most 20 files can be attached to one prompt");
  });

  test("--file is repeatable, and the record names the files the turn carried", async () => {
    const directory = await folder({ "secret.txt": "PERIWINKLE-42", "beta.csv": "x,y" });
    const { session, calls } = fakeSession(turnStream("conversation-9"));
    await withDaemon(session, async (socketPath) => {
      let rendered: unknown;
      await runApplication(
        [
          "chatgpt",
          "prompt",
          "hi",
          "--file",
          join(directory, "secret.txt"),
          "--file",
          join(directory, "beta.csv"),
          "--json",
        ],
        dependencies({ ...atSocket(socketPath), renderOutput: (value) => void (rendered = value) }),
      );

      expect(calls.filter((call) => call.startsWith("file:"))).toEqual([
        "file:secret.txt:text/plain:PERIWINKLE-42",
        "file:beta.csv:text/csv:x,y",
      ]);
      expect(rendered).toEqual(expect.objectContaining({ files: ["secret.txt", "beta.csv"] }));
    });
  });

  test("a missing --file fails before the daemon is asked anything", async () => {
    const { session, calls } = fakeSession(turnStream());
    await withDaemon(session, async (socketPath) => {
      await expect(
        runApplication(
          ["chatgpt", "prompt", "hi", "--file", "/nonexistent/mini-edith/secret.txt"],
          dependencies(atSocket(socketPath)),
        ),
      ).rejects.toThrow("--file /nonexistent/mini-edith/secret.txt is not a readable file");
      expect(calls.filter((call) => call.startsWith("ask:"))).toEqual([]);
    });
  });
});

describe("ChatGPT follow-up prompting", () => {
  test("bare --continue does not consume the prompt text", async () => {
    // The failure the `booleanOptions` set exists to prevent: without it, this reads "what" as the
    // conversation id and drops the rest of the words.
    const { session, calls } = fakeSession(turnStream("conversation-1"));
    await withDaemon(session, async (socketPath) => {
      const config = { ...atSocket(socketPath), renderOutput: () => undefined };
      // Establishes a conversation to continue.
      await runApplication(["chatgpt", "prompt", "hi"], dependencies(config));
      await runApplication(["chatgpt", "prompt", "--continue", "what", "about", "X"], dependencies(config));
      expect(calls).toContain("open:conversation-1");
      expect(calls).toContain("ask:what about X:search=true:timeout=300000");
    });
  });

  test("--continue=<id> targets that conversation", async () => {
    const { session, calls } = fakeSession(turnStream("conversation-9"));
    await withDaemon(session, async (socketPath) => {
      await runApplication(
        ["chatgpt", "prompt", "hi", "--continue=conversation-9"],
        dependencies({ ...atSocket(socketPath), renderOutput: () => undefined }),
      );
      expect(calls).toEqual(["open:conversation-9", "ask:hi:search=true:timeout=300000"]);
    });
  });

  test("rejects an empty --continue value, naming the missing value", async () => {
    await expect(runApplication(["chatgpt", "prompt", "hi", "--continue="], dependencies())).rejects.toThrow(
      "--continue requires a value",
    );
  });

  test("a plain prompt with no --continue still opens a new thread", async () => {
    const { session, calls } = fakeSession(turnStream());
    await withDaemon(session, async (socketPath) => {
      await runApplication(
        ["chatgpt", "prompt", "hi"],
        dependencies({ ...atSocket(socketPath), renderOutput: () => undefined }),
      );
      expect(calls).toEqual(["open:none", "ask:hi:search=true:timeout=300000"]);
    });
  });

  test("bare --continue against a daemon with nothing remembered fails naming both exits", async () => {
    const { session } = fakeSession(turnStream());
    await withDaemon(session, async (socketPath) => {
      await expect(
        runApplication(["chatgpt", "prompt", "hi", "--continue"], dependencies(atSocket(socketPath))),
      ).rejects.toThrow(
        'There is no ChatGPT conversation to continue in session "default" yet. ' +
          "Prompt once without --continue, or pass --continue=<id> to continue a specific one.",
      );
    });
  });

  test("a second --continue targets the conversation the first prompt landed in", async () => {
    const { session, calls } = fakeSession(turnStream("conversation-a"));
    await withDaemon(session, async (socketPath) => {
      const config = { ...atSocket(socketPath), renderOutput: () => undefined };
      await runApplication(["chatgpt", "prompt", "first"], dependencies(config));
      await runApplication(["chatgpt", "prompt", "second", "--continue"], dependencies(config));
      expect(calls).toEqual([
        "open:none",
        "ask:first:search=true:timeout=300000",
        "open:conversation-a",
        "ask:second:search=true:timeout=300000",
      ]);
    });
  });

  test("an explicit id overrides the remembered one", async () => {
    const { session, calls } = fakeSession(turnStream("conversation-a"));
    await withDaemon(session, async (socketPath) => {
      const config = { ...atSocket(socketPath), renderOutput: () => undefined };
      await runApplication(["chatgpt", "prompt", "first"], dependencies(config));
      await runApplication(["chatgpt", "prompt", "second", "--continue=conversation-other"], dependencies(config));
      expect(calls).toEqual([
        "open:none",
        "ask:first:search=true:timeout=300000",
        "open:conversation-other",
        "ask:second:search=true:timeout=300000",
      ]);
    });
  });

  test("--json reports continued for a follow-up turn", async () => {
    const { session } = fakeSession(turnStream("conversation-9"));
    await withDaemon(session, async (socketPath) => {
      let rendered: Record<string, unknown> = {};
      await runApplication(
        ["chatgpt", "prompt", "hi", "--continue=conversation-9", "--json"],
        dependencies({
          ...atSocket(socketPath),
          renderOutput: (value) => void (rendered = value as Record<string, unknown>),
        }),
      );
      expect(rendered.continued).toBe(true);
    });
  });
});

describe("ChatGPT status and stop against a running daemon", () => {
  test("reports a live session", async () => {
    const { session } = fakeSession(turnStream());
    await withDaemon(session, async (socketPath) => {
      let rendered: Record<string, unknown> = {};
      await runApplication(
        ["chatgpt", "status"],
        dependencies({
          ...atSocket(socketPath),
          renderOutput: (value) => void (rendered = value as Record<string, unknown>),
        }),
      );
      expect(rendered.running).toBe(true);
      expect(rendered.browserOpen).toBe(true);
      expect(rendered.signedIn).toBe(true);
      expect(rendered.busy).toBe(false);
      expect(rendered.pid).toBe(process.pid);
    });
  });

  test("reports a running daemon that has lost its window as such, not as signed out", async () => {
    const { session } = fakeSession(turnStream(), { started: async () => false });
    await withDaemon(session, async (socketPath) => {
      let rendered: Record<string, unknown> = {};
      await runApplication(
        ["chatgpt", "status"],
        dependencies({
          ...atSocket(socketPath),
          renderOutput: (value) => void (rendered = value as Record<string, unknown>),
        }),
      );
      // `running` alone answers "is the socket there", which would mislead a reader into signing in to a
      // session that has no window to sign in to.
      expect(rendered.running).toBe(true);
      expect(rendered.browserOpen).toBe(false);
      expect(rendered.signedIn).toBe(false);
    });
  });

  test("asks a live daemon to stop and reports it", async () => {
    const { session } = fakeSession(turnStream());
    await withDaemon(session, async (socketPath, daemon) => {
      const lines: string[] = [];
      await runApplication(
        ["chatgpt", "stop"],
        dependencies({ ...atSocket(socketPath), writeLine: (line) => lines.push(line) }),
      );
      expect(lines).toEqual(["ChatGPT session stopping."]);
      // The command's job is to release the daemon's own wait, which is what shuts the browser down.
      await daemon.stopped();
    });
  });

  test("is reachable through the gpt alias", async () => {
    const { session, calls } = fakeSession(turnStream());
    await withDaemon(session, async (socketPath) => {
      await runApplication(
        ["gpt", "prompt", "hi"],
        dependencies({ ...atSocket(socketPath), renderOutput: () => undefined }),
      );
      expect(calls).toEqual(["open:none", "ask:hi:search=true:timeout=300000"]);
    });
  });
});

describe("ChatGPT named sessions", () => {
  test("--session does not consume the prompt text", async () => {
    // The trap the `booleanOptions` set cannot close, because `--session` takes a value: this must send
    // session `research` and a prompt of exactly `what about X`, never a prompt of `research what about X`.
    const { session, calls } = fakeSession(turnStream("conversation-r"));
    await withDaemon(session, async (socketPath) => {
      let rendered: Record<string, unknown> = {};
      await runApplication(
        ["chatgpt", "prompt", "--session", "research", "what", "about", "X", "--json"],
        dependencies({
          ...atSocket(socketPath),
          renderOutput: (value) => void (rendered = value as Record<string, unknown>),
        }),
      );
      expect(rendered.prompt).toBe("what about X");
      expect(rendered.session).toBe("research");
      expect(calls).toEqual(["open:none", "ask:what about X:search=true:timeout=300000"]);
    });
  });

  test("refuses a session name containing a space, rather than binding one nobody meant", async () => {
    // The residual mistake of a forgotten name, made loud: without the pattern this would bind a session
    // called "how do I ..." and send no prompt at all.
    await expect(
      runApplication(["chatgpt", "prompt", "--session", "how do I upgrade"], dependencies()),
    ).rejects.toThrow("Invalid ChatGPT session name");
  });

  test("rejects a bare --session with no name", async () => {
    await expect(runApplication(["chatgpt", "prompt", "hi", "--session="], dependencies())).rejects.toThrow(
      "Invalid ChatGPT session name",
    );
  });

  test("refuses --new beside --continue instead of picking one silently", async () => {
    await expect(
      runApplication(["chatgpt", "prompt", "hi", "--session", "a", "--new", "--continue"], dependencies()),
    ).rejects.toThrow("--new and --continue cannot be combined");
  });

  test("interleaves two named sessions, each turn landing in its own thread", async () => {
    const streams = new Map([
      ["alpha", turnStream("conversation-alpha")],
      ["beta", turnStream("conversation-beta")],
    ]);
    const opened: string[] = [];
    const { session } = fakeSession(turnStream(), {
      open: async (conversation) => void opened.push(conversation ?? "none"),
      ask: async (prompt, options) => ({
        raw: streams.get(prompt) ?? turnStream(options.conversation ?? "conversation-alpha"),
        searchRequested: options.search,
        prompt,
        conversation: options.conversation,
        files: [],
        elapsedMs: 7,
      }),
    });

    await withDaemon(session, async (socketPath) => {
      const config = { ...atSocket(socketPath), renderOutput: () => undefined };
      await runApplication(["chatgpt", "prompt", "alpha", "--session", "alpha"], dependencies(config));
      await runApplication(["chatgpt", "prompt", "beta", "--session", "beta"], dependencies(config));
      await runApplication(
        ["chatgpt", "prompt", "which", "did", "you", "list", "--session", "alpha", "--continue"],
        dependencies(config),
      );

      // The third turn targets the first's thread and not the second's. That crossing is the failure
      // this whole feature exists to fix.
      expect(opened).toEqual(["none", "none", "conversation-alpha"]);
    });
  });

  test("keeps bindings across a daemon restart, and rebinds on --new", async () => {
    const store = await sessionStore();
    const opened: string[] = [];
    const { session } = fakeSession(turnStream("conversation-alpha"), {
      open: async (conversation) => void opened.push(conversation ?? "none"),
    });
    const run = (argv: string[], socketPath: string): Promise<unknown> => {
      return runApplication(argv, dependencies({ ...atSocket(socketPath), renderOutput: () => undefined }));
    };

    await withDaemon(
      session,
      async (socketPath) => {
        await run(["chatgpt", "prompt", "first", "--session", "alpha"], socketPath);
      },
      store,
    );
    await withDaemon(
      session,
      async (socketPath) => {
        await run(["chatgpt", "prompt", "second", "--session", "alpha"], socketPath);
        await run(["chatgpt", "prompt", "third", "--session", "alpha", "--new"], socketPath);
      },
      store,
    );

    expect(opened).toEqual(["none", "conversation-alpha", "none"]);
  });

  test("reports a dead binding as rebindable rather than starting an unrelated thread", async () => {
    const store = await sessionStore();
    await store.save(new Map([["alpha", "conversation-deleted"]]));
    const { session } = fakeSession(turnStream(), {
      open: async (conversation) => {
        if (conversation !== undefined) throw new Error("ChatGPT did not land on the conversation");
      },
    });

    await withDaemon(
      session,
      async (socketPath) => {
        await expect(
          runApplication(["chatgpt", "prompt", "hi", "--session", "alpha"], dependencies(atSocket(socketPath))),
        ).rejects.toThrow("--session alpha --new");
      },
      store,
    );
  });

  test("lists the bindings as a table", async () => {
    const store = await sessionStore();
    await store.save(new Map([["alpha", "00000000-0000-4000-8000-0000000000c1"]]));
    const { session } = fakeSession(turnStream());

    await withDaemon(
      session,
      async (socketPath) => {
        let rendered: unknown;
        await runApplication(
          ["chatgpt", "sessions"],
          dependencies({ ...atSocket(socketPath), renderOutput: (value) => void (rendered = value) }),
        );
        expect(rendered).toEqual([
          {
            session: "alpha",
            conversation: "00000000-0000-4000-8000-0000000000c1",
            title: "Deno unstable KV flag history",
          },
        ]);
      },
      store,
    );
  });
});

describe("ChatGPT conversation reads", () => {
  test("names recent conversations as a table", async () => {
    const { session, calls } = fakeSession(turnStream());
    await withDaemon(session, async (socketPath) => {
      let rendered: unknown;
      await runApplication(
        ["chatgpt", "list", "--limit", "3"],
        dependencies({ ...atSocket(socketPath), renderOutput: (value) => void (rendered = value) }),
      );
      expect(rendered).toEqual([
        {
          id: "00000000-0000-4000-8000-0000000000c1",
          title: "Deno unstable KV flag history",
          updated: "2025-06-27T04:33:20.000Z",
          archived: false,
        },
        {
          id: "00000000-0000-4000-8000-0000000000c2",
          title: "Archived: Bun test runner flags",
          updated: "2025-06-26T02:06:40.000Z",
          archived: true,
        },
        {
          id: "00000000-0000-4000-8000-0000000000c3",
          title: "(untitled)",
          updated: "2025-06-25T01:05:00.000Z",
          archived: false,
        },
      ]);
      expect(calls).toEqual(["list:3:0"]);
    });
  });

  test("passes an offset of zero through, which the shared integer parser cannot express", async () => {
    const { session, calls } = fakeSession(turnStream());
    await withDaemon(session, async (socketPath) => {
      await runApplication(
        ["chatgpt", "list", "--offset", "0", "--limit", "5"],
        dependencies({ ...atSocket(socketPath), renderOutput: () => undefined }),
      );
      expect(calls).toEqual(["list:5:0"]);
    });
  });

  test("rejects a negative offset", async () => {
    await expect(runApplication(["chatgpt", "list", "--offset", "-1"], dependencies())).rejects.toThrow(
      "--offset must be an integer of 0 or more",
    );
  });

  test("prints a conversation mini-edith never created as speaker-prefixed turns with sources", async () => {
    const { session, calls } = fakeSession(turnStream());
    await withDaemon(session, async (socketPath) => {
      let rendered = "";
      await runApplication(
        ["chatgpt", "read", "00000000-0000-4000-8000-0000000000c1"],
        dependencies({
          ...atSocket(socketPath),
          renderOutput: (value) => void (rendered = value as string),
        }),
      );
      expect(rendered).toStartWith("Deno unstable KV flag history (00000000-0000-4000-8000-0000000000c1)\n\nYou:\n");
      expect(rendered).toContain("which Deno release first shipped the --unstable-kv flag?");
      expect(rendered).toContain("ChatGPT:\n");
      expect(rendered).toContain("Sources:\n[1] Deno — Deno 1.38");
      expect(rendered).not.toMatch(/[\ue200-\ue206]/u);
      // No thoughts, no reasoning recap, no tool output, no preambles, no abandoned branch.
      expect(rendered).not.toContain("Looking up the Deno release notes now");
      expect(rendered).not.toContain("nothing here was ever kept");
      expect(calls).toEqual(["fetch:00000000-0000-4000-8000-0000000000c1"]);
    });
  });

  test("reads a bound session's thread without the caller typing an id", async () => {
    const store = await sessionStore();
    await store.save(new Map([["alpha", "00000000-0000-4000-8000-0000000000c1"]]));
    const { session, calls } = fakeSession(turnStream());

    await withDaemon(
      session,
      async (socketPath) => {
        await runApplication(
          ["chatgpt", "read", "--session", "alpha"],
          dependencies({ ...atSocket(socketPath), renderOutput: () => undefined }),
        );
        expect(calls).toContain("fetch:00000000-0000-4000-8000-0000000000c1");
      },
      store,
    );
  });

  test("names the listing command for a session that is not bound", async () => {
    const { session } = fakeSession(turnStream());
    await withDaemon(session, async (socketPath) => {
      await expect(
        runApplication(["chatgpt", "read", "--session", "nope"], dependencies(atSocket(socketPath))),
      ).rejects.toThrow('No ChatGPT session named "nope"');
    });
  });

  test("requires exactly one of an id and a session", async () => {
    await expect(runApplication(["chatgpt", "read"], dependencies())).rejects.toThrow(
      "ChatGPT read requires a conversation id or --session <name>",
    );
    await expect(runApplication(["chatgpt", "read", "an-id", "--session", "alpha"], dependencies())).rejects.toThrow(
      "not both",
    );
    await expect(runApplication(["chatgpt", "read", "one", "two"], dependencies())).rejects.toThrow(
      "ChatGPT read accepts one conversation id",
    );
  });

  test("returns the transcript as a record under --json", async () => {
    const { session } = fakeSession(turnStream());
    await withDaemon(session, async (socketPath) => {
      let rendered: Record<string, unknown> = {};
      let asJson = false;
      await runApplication(
        ["chatgpt", "read", "00000000-0000-4000-8000-0000000000c1", "--json"],
        dependencies({
          ...atSocket(socketPath),
          renderOutput: (value, json) => {
            rendered = value as Record<string, unknown>;
            asJson = json;
          },
        }),
      );
      expect(asJson).toBe(true);
      expect(rendered.title).toBe("Deno unstable KV flag history");
      expect(rendered.turns).toHaveLength(2);
    });
  });
});

describe("ChatGPT image against a running daemon", () => {
  /** A private directory, so `--out` names a path no other test can have created. */
  async function outPath(name = "crane.png"): Promise<string> {
    return join(await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-image-cli-")), name);
  }

  test("writes the file and prints only where it went and what it is", async () => {
    const { session, calls } = fakeSession(turnStream("conversation-9"));
    const out = await outPath();
    const lines: string[] = [];
    await withDaemon(session, async (socketPath) => {
      await runApplication(
        ["chatgpt", "image", "a", "red", "crane", "--out", out],
        dependencies({ ...atSocket(socketPath), writeLine: (line) => lines.push(line) }),
      );
      // Byte for byte, because a base64 round-trip that loses the header still writes a plausible file.
      expect(new Uint8Array(await readFile(out))).toEqual(new Uint8Array(imageBytes));
      expect(lines).toEqual([
        `${out} (${imageBytes.length} bytes, image/png, 1024x1024)`,
        "Conversation: conversation-9",
      ]);
      // The unquoted words arrive as separate positionals, so the adapter has to rejoin them.
      expect(calls).toEqual(["open:none", "image:a red crane:timeout=300000:max=33554432"]);
    });
  });

  test("requires --out, and says so before the daemon is contacted", async () => {
    const socketPath = await absentSocket();
    await expect(
      runApplication(["chatgpt", "image", "a red crane"], dependencies(atSocket(socketPath))),
    ).rejects.toThrow(/--out/);
  });

  test("refuses an existing target before spending a generation on it", async () => {
    const out = await outPath();
    await writeFile(out, "existing");
    const { session, calls } = fakeSession(turnStream());
    await withDaemon(session, async (socketPath) => {
      await expect(
        runApplication(["chatgpt", "image", "a red crane", "--out", out], dependencies(atSocket(socketPath))),
      ).rejects.toThrow(`${out} already exists. Pass --force to overwrite it.`);
      // Nothing was drawn: the whole point of checking first is not paying for the turn.
      expect(calls).toEqual([]);
      expect(await readFile(out, "utf8")).toBe("existing");
    });
  });

  test("an image that cannot be written names the job that still holds it", async () => {
    const out = join(await outPath(), "missing", "crane.png");
    const { session } = fakeSession(turnStream());
    await withDaemon(session, async (socketPath) => {
      await expect(
        runApplication(["chatgpt", "image", "a red crane", "--out", out], dependencies(atSocket(socketPath))),
      ).rejects.toThrow(/The image was generated; write it with: mini-edith chatgpt job j_\w+ --out <file>$/);
    });
  });

  test("--force overwrites, and does not swallow the prompt text", async () => {
    // The `booleanOptions` entry this pins: without it, `--force` reads "a red crane" as its value and
    // the command reports a missing prompt instead of drawing one.
    const out = await outPath();
    await writeFile(out, "existing");
    const { session, calls } = fakeSession(turnStream("conversation-9"));
    await withDaemon(session, async (socketPath) => {
      await runApplication(
        ["chatgpt", "image", "--force", "a red crane", "--out", out],
        dependencies({ ...atSocket(socketPath), writeLine: () => undefined }),
      );
      expect(calls).toContain("image:a red crane:timeout=300000:max=33554432");
      expect(new Uint8Array(await readFile(out))).toEqual(new Uint8Array(imageBytes));
    });
  });

  test("rejects a value on --force rather than treating it as the prompt", async () => {
    const socketPath = await absentSocket();
    await expect(
      runApplication(
        ["chatgpt", "image", "--force=yes", "a red crane", "--out", "x.png"],
        dependencies(atSocket(socketPath)),
      ),
    ).rejects.toThrow(/--force/);
  });

  test("rejects an image with no prompt text", async () => {
    const socketPath = await absentSocket();
    await expect(
      runApplication(["chatgpt", "image", "--out", "x.png"], dependencies(atSocket(socketPath))),
    ).rejects.toThrow("ChatGPT image requires the prompt text");
  });

  test("returns the structured record under --json, and never the bytes", async () => {
    const out = await outPath();
    const { session } = fakeSession(turnStream("conversation-9"));
    await withDaemon(session, async (socketPath) => {
      let rendered: unknown;
      let asJson = false;
      await runApplication(
        ["chatgpt", "image", "a red crane", "--out", out, "--json"],
        dependencies({
          ...atSocket(socketPath),
          renderOutput: (value, json) => {
            rendered = value;
            asJson = json;
          },
        }),
      );
      expect(asJson).toBe(true);
      expect(rendered).toEqual({
        job: expect.stringMatching(/^j_[0-9a-f]{16}$/),
        path: out,
        fileId: "file-abc",
        fileName: "generated-image.png",
        mimeType: "image/png",
        bytes: imageBytes.length,
        width: 1024,
        height: 1024,
        prompt: "a red crane",
        conversationId: "conversation-9",
        additional: [],
        archived: false,
        continued: false,
        elapsedMs: 39_000,
      });
      // The payload lives at `out` and nowhere else; rendering it would put a megabyte on a terminal.
      expect(JSON.stringify(rendered)).not.toContain(imageData);
    });
  });

  test("names an image the turn also produced rather than dropping it", async () => {
    const out = await outPath();
    const lines: string[] = [];
    const { session } = fakeSession(turnStream("conversation-9"), {
      askForImage: async (text) => ({
        raw: turnStream("conversation-9"),
        prompt: text,
        data: imageData,
        fileId: "file-abc",
        fileName: "first.png",
        mimeType: "image/png",
        bytes: imageBytes.length,
        additional: [{ fileId: "file-def", fileName: "second.png", bytes: 4096 }],
        elapsedMs: 40_000,
      }),
    });
    await withDaemon(session, async (socketPath) => {
      await runApplication(
        ["chatgpt", "image", "two cranes", "--out", out],
        dependencies({ ...atSocket(socketPath), writeLine: (line) => lines.push(line) }),
      );
      expect(lines).toEqual([
        `${out} (${imageBytes.length} bytes, image/png)`,
        "Conversation: conversation-9",
        "Also generated, not written: second.png (file-def, 4096 bytes)",
      ]);
      // Only `--out` was written; the extra was named, not saved beside it.
      expect(new Uint8Array(await readFile(out))).toEqual(new Uint8Array(imageBytes));
    });
  });

  test("surfaces a refusal as a command failure, leaving no file behind", async () => {
    const out = await outPath();
    const { session } = fakeSession(turnStream(), {
      askForImage: async () => {
        throw new Error("ChatGPT answered without generating an image: I can't create that image.");
      },
    });
    await withDaemon(session, async (socketPath) => {
      await expect(
        runApplication(["chatgpt", "image", "something refused", "--out", out], dependencies(atSocket(socketPath))),
      ).rejects.toThrow("I can't create that image.");
      await expect(readFile(out)).rejects.toThrow();
    });
  });

  test("--continue and --session reach the daemon without consuming the prompt", async () => {
    const out = await outPath();
    const { session, calls } = fakeSession(turnStream("conversation-9"));
    await withDaemon(session, async (socketPath) => {
      const config = { ...atSocket(socketPath), writeLine: () => undefined, renderOutput: () => undefined };
      await runApplication(["chatgpt", "prompt", "hi", "--session", "art"], dependencies(config));
      await runApplication(
        ["chatgpt", "image", "a red crane", "--out", out, "--session", "art", "--continue"],
        dependencies(config),
      );
      expect(calls).toContain("image:a red crane:timeout=300000:max=33554432");
      expect(calls.filter((call) => call.startsWith("open:"))).toEqual(["open:none", "open:conversation-9"]);
    });
  });
});

describe("ChatGPT alias", () => {
  test("reaches prompt through the gpt alias", async () => {
    const { session, calls } = fakeSession(turnStream());
    await withDaemon(session, async (socketPath) => {
      await runApplication(
        ["gpt", "prompt", "hi"],
        dependencies({ ...atSocket(socketPath), renderOutput: () => undefined }),
      );
      expect(calls).toEqual(["open:none", "ask:hi:search=true:timeout=300000"]);
    });
  });
});

/**
 * Importing a session reads another browser's Keychain item, which is a prompt on the user's screen and
 * the reason decision 017 makes the command confirmed. These cover the validation that runs before any
 * of that happens; the decryption itself is pinned in test/core/session/chromium-profile.test.ts.
 */
describe("ChatGPT session import validation", () => {
  const base = ["chatgpt", "import-session", "--from", "brave"];
  // The import is macOS-only, and `chatgpt profiles` and `import-session` both refuse elsewhere before
  // any option past the shared parsing is judged. So the checks that outlive that refusal are pinned on
  // the platform that reaches them, and the refusal itself is pinned on the platforms that get it.
  const onMac = test.if(chromiumImportSupported());
  const offMac = test.if(!chromiumImportSupported());

  onMac("refuses without explicit confirmation, before reading any Keychain item", async () => {
    await expect(runApplication(base, dependencies())).rejects.toThrow(
      "ChatGPT import-session reads the source browser's Keychain item and requires explicit --confirm",
    );
  });

  test("requires the source browser to be named", async () => {
    await expect(runApplication(["chatgpt", "import-session", "--confirm"], dependencies())).rejects.toThrow(
      "Missing required option --from",
    );
  });

  test("rejects an unknown option rather than silently ignoring it", async () => {
    await expect(runApplication([...base, "--source", "x", "--confirm"], dependencies())).rejects.toThrow(
      "Unknown option(s): --source",
    );
  });

  test("accepts no positional arguments", async () => {
    // The name goes in --profile; a bare positional is the mistake of spelling it like an argument.
    // `--confirm` is placed last because the parser reads a following bare word as its value.
    await expect(runApplication([...base, "Personal", "--confirm"], dependencies())).rejects.toThrow(
      "ChatGPT import-session accepts no arguments",
    );
  });

  onMac("names the browsers it knows when given one it does not", async () => {
    await expect(
      runApplication(["chatgpt", "import-session", "--from", "safari", "--confirm"], dependencies()),
    ).rejects.toThrow('Unknown browser "safari". Known browsers: brave, chrome, edge, chromium');
  });

  onMac("names the profile it could not find before it reaches the Keychain", async () => {
    // Deliberately stops at profile resolution. Nothing in this suite may reach `readImportableCookies`,
    // because its first act is to ask macOS to unlock a browser's safe-storage item, and a test that
    // pops a Keychain dialog on whoever runs it is not a test.
    const directory = await mkdtemp(join(tmpdir(), "mini-edith-import-empty-"));
    try {
      await writeFile(
        join(directory, "Local State"),
        JSON.stringify({ profile: { info_cache: { Default: { name: "Personal" } } } }),
      );

      await expect(
        runApplication([...base, "--dir", directory, "--profile", "Personal", "--confirm"], dependencies()),
      ).rejects.toThrow('Brave profile "Personal" has no cookie store at');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  onMac("lists profiles without requiring confirmation, because it decrypts nothing", async () => {
    // The listing reads cookie names and hosts only, so it opens no Keychain item. Requiring --confirm
    // here would make a user authorise a decryption to find out which profile to name.
    const directory = await mkdtemp(join(tmpdir(), "mini-edith-profiles-"));
    try {
      await mkdir(join(directory, "Default"), { recursive: true });
      await writeFile(join(directory, "Default", "Cookies"), "");
      await writeFile(
        join(directory, "Local State"),
        JSON.stringify({ profile: { info_cache: { Default: { name: "Personal" } } } }),
      );

      let rendered: unknown;
      await runApplication(
        ["chatgpt", "profiles", "--from", "brave", "--dir", directory, "--json"],
        dependencies({ renderOutput: (value) => void (rendered = value) }),
      );

      const rows = rendered as Array<Record<string, unknown>>;
      // An empty cookie store is not a readable database, and the probe answers false rather than
      // failing the whole survey over one profile.
      expect(rows).toEqual([{ browser: "brave", profile: "Personal", directory: "Default", session: false }]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  onMac("refuses a user-data directory that names no browser", async () => {
    await expect(runApplication(["chatgpt", "profiles", "--dir", "/tmp"], dependencies())).rejects.toThrow(
      "--dir names one browser's user-data directory, so it requires --from",
    );
  });

  offMac("refuses both commands on a platform without the Keychain, naming the platform", async () => {
    // Named before --confirm is judged: on this machine no flag makes the import work, and being sent
    // back for a flag that changes nothing would be two round trips to the same wall.
    await expect(runApplication(base, dependencies())).rejects.toThrow(unsupportedPlatformMessage(chatgptImportTarget));
    await expect(runApplication(["chatgpt", "profiles"], dependencies())).rejects.toThrow(
      unsupportedPlatformMessage(chatgptImportTarget),
    );
  });

  test("offers the import on the help page with its confirmation flag", () => {
    const tool = toolRegistry.find((candidate) => candidate.area === "chatgpt");
    const usage = tool?.commands["import-session"]?.usage;
    const text = typeof usage === "string" ? usage : (usage ?? []).join("\n");

    expect(text).toContain("--from <brave|chrome|edge|chromium>");
    expect(text).toContain("--confirm");
    expect(text).toContain("[--restart]");
  });
});

describe("ChatGPT prompt jobs", () => {
  function gatedSession(): { session: ChatGptSession; release: () => void } {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { session } = fakeSession(turnStream("conversation-9"), {
      ask: async (prompt, options) => {
        await gate;
        return { raw: turnStream("conversation-9"), searchRequested: options.search, prompt, files: [], elapsedMs: 7 };
      },
    });
    return { session, release };
  }

  async function run(
    socketPath: string,
    argv: string[],
  ): Promise<{ lines: string[]; errors: string[]; value: unknown }> {
    const lines: string[] = [];
    const errors: string[] = [];
    let value: unknown;
    await runApplication(
      argv,
      dependencies({
        ...atSocket(socketPath),
        writeLine: (line) => lines.push(line),
        writeError: (line) => errors.push(line),
        renderOutput: (rendered) => {
          value = rendered;
        },
      }),
    );
    return { lines, errors, value };
  }

  test("--async prints the job at once, and job --wait later prints the answer", async () => {
    const { session, release } = gatedSession();
    await withDaemon(session, async (socketPath) => {
      const submitted = await run(socketPath, ["chatgpt", "prompt", "hi", "--async", "--json"]);
      const job = (submitted.value as { job: string }).job;
      expect(submitted.value).toEqual({ job: expect.stringMatching(/^j_[0-9a-f]{16}$/), state: "queued", position: 1 });

      const pending = await run(socketPath, ["chatgpt", "job", job, "--json"]);
      expect(pending.value).toMatchObject({ job, kind: "prompt", state: "running" });

      const listed = await run(socketPath, ["chatgpt", "jobs", "--json"]);
      expect(listed.value).toEqual([expect.objectContaining({ id: job, kind: "prompt", session: "default" })]);

      release();
      const done = await run(socketPath, ["chatgpt", "job", job, "--wait", "--json"]);
      expect(done.value).toMatchObject({ job, prompt: "hi", answer: "Answer text [1]" });
    });
  });

  test("a wait that runs out names the job, exits 3, and leaves it running", async () => {
    const { session, release } = gatedSession();
    await withDaemon(session, async (socketPath) => {
      const submitted = await run(socketPath, ["chatgpt", "prompt", "hi", "--async", "--json"]);
      const job = (submitted.value as { job: string }).job;
      const previous = process.exitCode;
      try {
        const waited = await run(socketPath, ["chatgpt", "job", job, "--wait", "--timeout", "1"]);
        expect(waited.errors).toEqual([
          `job ${job} is still running; read it later with: mini-edith chatgpt job ${job}`,
        ]);
        expect(process.exitCode).toBe(3);
      } finally {
        // Bun ignores an assignment of undefined, which would leave the whole test run exiting with 3.
        process.exitCode = previous ?? 0;
      }
      const still = await run(socketPath, ["chatgpt", "job", job, "--json"]);
      expect(still.value).toMatchObject({ state: "running" });
      release();
    });
  });

  test("cancels a queued job, and refuses a job id it does not know", async () => {
    const { session, release } = gatedSession();
    await withDaemon(session, async (socketPath) => {
      await run(socketPath, ["chatgpt", "prompt", "one", "--async"]);
      const second = await run(socketPath, ["chatgpt", "prompt", "two", "--async", "--json"]);
      const job = (second.value as { job: string }).job;
      const cancelled = await run(socketPath, ["chatgpt", "cancel", job, "--json"]);
      expect(cancelled.value).toEqual({ job, state: "cancelled" });
      await expect(run(socketPath, ["chatgpt", "job", "j_0000000000000000"])).rejects.toThrow(
        "No ChatGPT job j_0000000000000000",
      );
      await expect(run(socketPath, ["chatgpt", "job", "not-a-job"])).rejects.toThrow();
      release();
    });
  });

  test("refuses --out on an async image, and writes it later from the job", async () => {
    const { session } = fakeSession(turnStream("conversation-9"));
    const out = join(await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-job-image-")), "crane.png");
    await withDaemon(session, async (socketPath) => {
      await expect(run(socketPath, ["chatgpt", "image", "a crane", "--async", "--out", out])).rejects.toThrow(
        "ChatGPT image --async writes no file; write it later with: mini-edith chatgpt job <id> --out <file>",
      );
      const submitted = await run(socketPath, ["chatgpt", "image", "a crane", "--async", "--json"]);
      const job = (submitted.value as { job: string }).job;
      await run(socketPath, ["chatgpt", "job", job, "--wait", "--out", out]);
      expect(new Uint8Array(await readFile(out))).toEqual(new Uint8Array(imageBytes));
    });
  });
});
