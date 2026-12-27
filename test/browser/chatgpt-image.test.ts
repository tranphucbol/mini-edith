import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { BrowserContext } from "playwright";
import { ChatGptBrowser, type ChatGptContextLauncher, type ChatGptStreamReader } from "@/browser/chatgpt.ts";
import { applyStream, conversationId, messageText, selectAnswer } from "@/services/chatgpt/delta.ts";
import type { Config } from "@/core/config.ts";
import type { DirectoryLock } from "@/core/session/lock.ts";
import { testConfig } from "../cli/harness.ts";
import { composerEvaluate, toolMenuText, type ToolMenuOptions } from "./harness.ts";

/**
 * An image turn is the one turn whose stream is not the answer.
 *
 * The recorded POST closes carrying a `tool` message with `parts: []` and nothing else, so every
 * assertion here is about the two phases that follow it: the library poll that eventually reports a ready
 * file, and the two-hop download whose length is checked against what the library promised. The fake
 * therefore has to do both jobs at once — fire a conversation response like the `ask` fake, and run the
 * page-side `fetch` callbacks for real like the API fake — because a fake that only did one of them could
 * not tell a poll that never yields from a download that never happened.
 */

const fixtures = join(import.meta.dir, "../fixtures");
const imageStream = readFileSync(join(fixtures, "chatgpt-image.sse"), "utf8");
const libraryFixture: unknown = JSON.parse(readFileSync(join(fixtures, "chatgpt-conversation-files.json"), "utf8"));

/** The conversation the recorded image stream reports, which its request body does not carry. */
const streamConversation = "00000000-0000-4000-8000-0000000000f1";
const imageFileId = "file-00000000000000000000000000000001";
/** The size the recorded library response reported, matched exactly by the measured download. */
const imageBytes = 930570;

const chunkedSession = [
  { name: "__Secure-next-auth.session-token.0", value: "first-half" },
  { name: "__Secure-next-auth.session-token.1", value: "second-half" },
];

const signedUrl = "https://files.test/signed-download";

/** Exactly what the daemon hands the browser, so these tests read the stream the way the daemon does. */
const realStream: ChatGptStreamReader = {
  conversation: (raw) => conversationId(applyStream(raw)),
  assistantText: (raw) => {
    const answer = selectAnswer(applyStream(raw));
    return answer ? messageText(answer).trim() || undefined : undefined;
  },
};

function fakeLock(): DirectoryLock {
  return { acquire: async () => ({ release: async () => undefined }) };
}

/** One library response, as the endpoint shapes it. */
function library(...items: Array<Record<string, unknown>>): { items: Array<Record<string, unknown>> } {
  return { items };
}

function readyImage(fileId = imageFileId, bytes = imageBytes): Record<string, unknown> {
  return {
    file_id: fileId,
    file_name: "generated-image.png",
    mime_type: "image/png",
    file_size_bytes: bytes,
    library_file_category: "image",
    state: "ready",
  };
}

interface ImageFixture {
  browser: ChatGptBrowser;
  /** Every backend path the page fetched, in order, including the download hops. */
  paths: string[];
  /** Every `waitForTimeout` the poll asked for, so the interval is observable rather than assumed. */
  waits: number[];
  composerActions: string[];
}

/**
 * A context that both fires a conversation response once the prompt is sent and runs page-side `fetch`
 * callbacks for real.
 *
 * `respond` receives the path and how many times the library endpoint has already answered, which is what
 * lets one test model "absent, absent, ready" — the measured shape of the poll — without a timer.
 */
function fakeImageContext(options: {
  requestBody: (composed: string) => Record<string, unknown>;
  responseBody?: () => string;
  respond?: (path: string, poll: number) => { ok: boolean; status: number; body: unknown };
  /** What the signed URL serves; defaults to exactly the length the library reported. */
  download?: () => Uint8Array;
  accessToken?: string;
  /** How the tools menu and the transcript both offer "Create image". */
  toolMenu?: ToolMenuOptions;
  /**
   * Which composers the page holds: the real one only, a hidden editor ahead of it in document order
   * (measured after Create image is chosen), or the hidden one alone.
   */
  composer?: "visible" | "hidden-first" | "none";
  /** What the composer keeps of a pasted prompt; everything by default. */
  keeps?: (text: string) => string;
}): { context: BrowserContext; paths: string[]; waits: number[]; composerActions: string[] } {
  const paths: string[] = [];
  const waits: number[] = [];
  const composerActions: string[] = [];
  let polls = 0;
  let composed = "";
  let sentText: string | undefined;
  const handlers = new Map<string, (event: unknown) => void>();

  /** Sends what the composer holds: the request leaves at once and its response follows shortly after. */
  const send = (): void => {
    if (sentText !== undefined) return;
    sentText = composed;
    composed = "";
    const request = {
      method: () => "POST",
      url: () => "https://chatgpt.com/backend-api/f/conversation",
      postData: () => JSON.stringify(options.requestBody(sentText ?? "")),
    };
    handlers.get("request")?.(request);
    setTimeout(() => {
      handlers.get("response")?.({
        request: () => request,
        url: () => "https://chatgpt.com/backend-api/f/conversation",
        text: async () => options.responseBody?.() ?? imageStream,
      });
    }, 5);
  };

  const respond =
    options.respond ??
    ((path: string) => {
      if (path.includes("/files?")) return { ok: true, status: 200, body: libraryFixture };
      if (path.endsWith("/download")) return { ok: true, status: 200, body: { download_url: signedUrl } };
      return { ok: true, status: 200, body: { mapping: {} } };
    });

  const served = options.download ?? ((): Uint8Array => new Uint8Array(imageBytes));

  const stub = async (input: string, init?: { method?: string; headers?: Record<string, string> }) => {
    if (input === "/api/auth/session") {
      return { ok: true, status: 200, json: async () => ({ accessToken: options.accessToken ?? "token" }) };
    }
    if (input === signedUrl) {
      paths.push(input);
      const bytes = served();
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      };
    }
    paths.push(input);
    const answer = respond(input, polls);
    if (input.includes("/files?")) polls += 1;
    void init;
    return { ok: answer.ok, status: answer.status, json: async () => answer.body };
  };

  const visibleComposer = {
    click: async () => {
      composerActions.push("click");
    },
    evaluate: composerEvaluate({
      text: () => composed,
      paste: (text) => {
        composerActions.push(`paste:${text}`);
        composed += options.keeps ? options.keeps(text) : text;
      },
    }),
    focus: async () => {
      composerActions.push("focus");
    },
    innerText: async () => composed,
    waitFor: async () => undefined,
  };
  /** The editor ChatGPT keeps off screen, which a click waits on until it times out. */
  const hiddenComposer = {
    ...visibleComposer,
    click: async () => {
      composerActions.push("click:hidden");
      throw new Error("locator.click: Timeout 10000ms exceeded.\n  - element is not visible");
    },
    waitFor: async () => {
      throw new Error("locator.waitFor: Timeout exceeded.");
    },
  };
  /** A composer that was on screen for the readiness check and is gone by the time it is clicked. */
  const vanishedComposer = {
    ...hiddenComposer,
    focus: async () => hiddenComposer.click(),
    waitFor: async () => undefined,
  };
  /**
   * The measured swap: the visible filter's first resolution lands on the outgoing editor, which was
   * still on screen, and a click waits on that element until it times out; a fresh click resolves again.
   */
  let staleResolutions = 1;
  const swappingComposer = {
    ...visibleComposer,
    click: async () => {
      if (staleResolutions-- > 0) return hiddenComposer.click();
      return visibleComposer.click();
    },
  };
  const composerMode = options.composer ?? "visible";
  const composerLocator = {
    // In document order, as a selector list resolves: the hidden copy comes first when the page has one.
    first: () => (composerMode === "visible" ? visibleComposer : hiddenComposer),
    filter: ({ visible }: { visible?: boolean }) => ({
      first: () => {
        if (!visible) return hiddenComposer;
        if (composerMode === "none") return vanishedComposer;
        return composerMode === "hidden-first" ? swappingComposer : visibleComposer;
      },
    }),
  };

  const page = {
    goto: async () => null,
    url: () => "https://chatgpt.com/",
    waitForLoadState: async () => undefined,
    waitForTimeout: async (ms: number) => {
      waits.push(ms);
      await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 3)));
    },
    locator: (selector: string) => {
      // No earlier turn left attachment tiles in this composer.
      if (selector.includes("data-composer-attachments")) return { count: async () => 0 };
      if (selector.includes("composer-plus-btn") || selector.includes("Add files")) {
        const plus = {
          first: () => ({
            click: async () => {
              composerActions.push(`click:${selector}`);
            },
          }),
        };
        return { ...plus, filter: () => plus };
      }
      if (selector.includes('button[type="submit"]')) {
        const sendButton = {
          first: () => ({
            click: async () => {
              composerActions.push("click:send");
              send();
            },
          }),
        };
        return { ...sendButton, filter: () => sendButton };
      }
      return composerLocator;
    },
    getByText: toolMenuText(composerActions, options.toolMenu),
    keyboard: {
      press: async (key: string) => {
        composerActions.push(`key:${key}`);
        if (key === "Enter") send();
        if (key === "Backspace") composed = "";
      },
    },
    evaluate: async <A, R>(callback: (argument: A) => Promise<R>, argument: A): Promise<R> => {
      const previous = globalThis.fetch;
      globalThis.fetch = stub as unknown as typeof globalThis.fetch;
      try {
        return await callback(argument);
      } finally {
        globalThis.fetch = previous;
      }
    },
  };

  const context = {
    cookies: async () => chunkedSession,
    once: () => undefined,
    close: async () => undefined,
    pages: () => [page],
    newPage: async () => page,
    newCDPSession: async () => ({
      send: async (method: string) => (method === "Browser.getWindowForTarget" ? { windowId: 1 } : {}),
      detach: async () => undefined,
    }),
    on: (event: string, handler: (event: unknown) => void) => {
      handlers.set(event, handler);
    },
    off: (event: string, handler: (event: unknown) => void) => {
      if (handlers.get(event) === handler) handlers.delete(event);
    },
  } as unknown as BrowserContext;

  return { context, paths, waits, composerActions };
}

/** The body an image turn's composer actually sends, with the pill the way ChatGPT serializes it. */
function imageRequest(extra: { conversation?: string; hints?: string[]; pill?: boolean } = {}) {
  return (composed: string): Record<string, unknown> => ({
    ...(extra.conversation ? { conversation_id: extra.conversation } : {}),
    messages: [
      {
        content: { parts: [`${extra.pill === false ? "" : "@Create image "}${composed}`] },
        metadata: {
          system_hints: extra.hints ?? ["picture_v2"],
          serialization_metadata: { custom_symbol_offsets: null },
        },
      },
    ],
  });
}

describe("chatgpt image turns", () => {
  let profile: string;

  beforeEach(async () => {
    profile = await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-image-"));
  });

  afterEach(async () => {
    await rm(profile, { recursive: true, force: true });
  });

  async function imageHarness(options: Parameters<typeof fakeImageContext>[0]): Promise<ImageFixture> {
    const { context, paths, waits, composerActions } = fakeImageContext(options);
    const config: Config = { ...testConfig, chatgptProfile: profile };
    const launch: ChatGptContextLauncher = async () => context;
    const browser = new ChatGptBrowser(config, undefined, launch, fakeLock());
    await browser.start();
    paths.length = 0;
    return { browser, paths, waits, composerActions };
  }

  test("returns the library's image even though the stream carried no content at all", async () => {
    // The recorded stream's only assistant-side message is a tool message with `parts: []`. If the
    // stream were treated as the answer, as `ask` treats it, this turn would produce nothing.
    expect(selectAnswer(applyStream(imageStream))).toBeUndefined();

    const fixture = await imageHarness({ requestBody: imageRequest() });
    const turn = await fixture.browser.askForImage("a small red origami crane on a plain white background", {
      maxBytes: 4_000_000,
      stream: realStream,
    });

    expect(turn.fileId).toBe(imageFileId);
    expect(turn.fileName).toBe("generated-image.png");
    expect(turn.mimeType).toBe("image/png");
    expect(turn.bytes).toBe(imageBytes);
    expect(Buffer.from(turn.data, "base64")).toHaveLength(imageBytes);
    // The id came from the stream: the request body of a turn opening a new thread carries none.
    expect(turn.conversation).toBe(streamConversation);
    expect(fixture.paths).toEqual([
      `/backend-api/conversations/${streamConversation}/files?limit=200`,
      `/backend-api/files/${imageFileId}/download`,
      signedUrl,
      `/backend-api/conversation/${streamConversation}`,
    ]);
  });

  test("selects the Create image tool before typing, and never a role candidate", async () => {
    const fixture = await imageHarness({ requestBody: imageRequest() });
    await fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, stream: realStream });

    // The clear precedes the pill: a clear afterwards would delete the mention with the draft.
    expect(fixture.composerActions).toEqual([
      "focus",
      "key:ControlOrMeta+A",
      "key:Backspace",
      'click:[data-testid="composer-plus-btn"]',
      "click:text:Create image@0",
      "click",
      "paste:a crane",
      "click:send",
    ]);
  });

  test("types into the visible composer when a hidden one sits ahead of it in the page", async () => {
    // Measured on Nov 20 2026: after Create image, ChatGPT keeps a hidden "Ask ChatGPT" editor first in
    // document order, and every click on the bare selector list waited out its timeout on that one.
    const fixture = await imageHarness({ requestBody: imageRequest(), composer: "hidden-first" });
    const turn = await fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, stream: realStream });

    expect(turn.fileId).toBe(imageFileId);
    // One attempt landed on the outgoing editor; the next resolved again and found the real one.
    expect(fixture.composerActions.filter((action) => action === "click:hidden")).toHaveLength(1);
    expect(fixture.composerActions).toContain("paste:a crane");
  });

  test("an image prompt the composer kept only in part is not sent", async () => {
    const fixture = await imageHarness({ requestBody: imageRequest(), keeps: (text) => text.slice(0, 3) });
    await expect(fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, stream: realStream })).rejects.toThrow(
      /held 3 characters where the prompt has 7.*Nothing was sent, and the composer was cleared/,
    );
    expect(fixture.composerActions).not.toContain("click:send");
  });

  test("an image prompt whose time has passed is not sent", async () => {
    const fixture = await imageHarness({ requestBody: imageRequest() });
    await expect(
      fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, stream: realStream, timeoutMs: 0 }),
    ).rejects.toThrow(/timeout passed before the prompt could be sent\. Nothing was sent/);
    expect(fixture.composerActions).not.toContain("click:send");
  });

  test("a composer that is not on screen fails with what happened and where the log is", async () => {
    const fixture = await imageHarness({ requestBody: imageRequest(), composer: "none" });
    const turn = fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, stream: realStream });

    await expect(turn).rejects.toThrow(/showed no visible composer to clear within 10s, so the prompt was not sent/);
    await expect(turn).rejects.toThrow(`The daemon's log is ${join(testConfig.dataRoot, "chatgpt.log")}.`);
    expect(fixture.composerActions).not.toContain("paste:a crane");
  });

  test("skips the label the transcript already shows and clicks the menu entry behind it", async () => {
    // A thread that already made an image renders "Create image" inside its own turn, ahead of the menu.
    const fixture = await imageHarness({ requestBody: imageRequest(), toolMenu: { transcriptCopies: 2 } });
    await fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, stream: realStream });

    expect(fixture.composerActions).toContain("click:text:Create image@2");
    expect(fixture.composerActions).not.toContain("click:text:Create image@0");
  });

  test("skips a sidebar chat titled after the tool rather than opening that old chat", async () => {
    // ChatGPT titles an image chat "Create image", so the history link sits ahead of the menu entry.
    const fixture = await imageHarness({ requestBody: imageRequest(), toolMenu: { sidebarCopies: 1 } });
    await fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, stream: realStream });

    expect(fixture.composerActions).toContain("click:text:Create image@1");
    expect(fixture.composerActions).not.toContain("click:text:Create image@0");
  });

  test("waits for the menu to paint rather than settling for a transcript copy", async () => {
    const fixture = await imageHarness({
      requestBody: imageRequest(),
      toolMenu: { transcriptCopies: 1, menuAfterPolls: 2 },
    });
    await fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, stream: realStream });

    expect(fixture.composerActions).toContain("click:text:Create image@1");
    expect(fixture.waits.slice(0, 2)).toEqual([200, 200]);
  });

  test("names the missing entry when only the transcript offers the label", async () => {
    const fixture = await imageHarness({
      requestBody: imageRequest(),
      toolMenu: { transcriptCopies: 1, menuEntry: false },
    });

    await expect(fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, stream: realStream })).rejects.toThrow(
      'The composer\'s tools menu showed no "Create image" entry in a menu button outside the conversation transcript.',
    );
  });

  test("strips the pill from the echoed prompt even though it serializes no offsets", async () => {
    const fixture = await imageHarness({ requestBody: imageRequest() });
    const turn = await fixture.browser.askForImage("a red crane", { maxBytes: 4_000_000, stream: realStream });
    // Ground truth is the body: it read `@Create image a red crane`, and the pill is not user text.
    expect(turn.prompt).toBe("a red crane");
  });

  test("a prompt the composer truncated fails rather than drawing the wrong thing", async () => {
    const fixture = await imageHarness({
      requestBody: () => ({
        messages: [
          {
            content: { parts: ["@Create image a red"] },
            metadata: { system_hints: ["picture_v2"], serialization_metadata: { custom_symbol_offsets: null } },
          },
        ],
      }),
    });
    await expect(
      fixture.browser.askForImage("a red origami crane on a plain white background sitting beside a cup", {
        maxBytes: 4_000_000,
        stream: realStream,
      }),
    ).rejects.toThrow(/the image would depict the wrong thing/);
    // The pill was stripped before the comparison; otherwise its characters would pad the coverage.
    expect(fixture.paths).toEqual([]);
  });

  test("a turn that reached ChatGPT without the image hint fails instead of polling for nothing", async () => {
    const fixture = await imageHarness({ requestBody: imageRequest({ hints: ["search"] }) });
    await expect(fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, stream: realStream })).rejects.toThrow(
      /accepted the prompt without the image hint/,
    );
    // Nothing was polled: the fault is in the composer, and a poll would only delay reporting it.
    expect(fixture.paths).toEqual([]);
  });

  const afterSending: [string, Parameters<typeof imageHarness>[0], { maxBytes?: number; conversation?: string }][] = [
    ["the image hint is missing", { requestBody: imageRequest({ hints: ["search"] }) }, {}],
    [
      "it went to another conversation",
      { requestBody: imageRequest({ conversation: "other" }) },
      { conversation: "a" },
    ],
    ["the stream names no conversation", { requestBody: imageRequest(), responseBody: () => "data: [DONE]\n" }, {}],
    ["the image is too large", { requestBody: imageRequest() }, { maxBytes: 1_000 }],
    ["the image arrives short", { requestBody: imageRequest(), download: () => new Uint8Array(4) }, {}],
  ];
  for (const [name, options, turn] of afterSending) {
    test(`an error after the click says that the prompt may have been sent, when ${name}`, async () => {
      const { browser } = await imageHarness(options);
      const failure = await browser
        .askForImage("a crane", { maxBytes: 4_000_000, stream: realStream, ...turn })
        .catch((error: unknown) => error);
      expect((failure as Error).message).toEndWith(
        " The prompt may have been sent; look for it with `mini-edith chatgpt list` before sending it again.",
      );
      expect((failure as Error).message).not.toMatch(/rerun/i);
    });
  }

  test("polls until a ready image appears rather than treating an empty library as a failure", async () => {
    const fixture = await imageHarness({
      requestBody: imageRequest(),
      respond: (path, poll) => {
        if (path.includes("/files?")) {
          return { ok: true, status: 200, body: poll < 2 ? library() : library(readyImage()) };
        }
        if (path.endsWith("/download")) return { ok: true, status: 200, body: { download_url: signedUrl } };
        return { ok: true, status: 200, body: { mapping: {} } };
      },
    });
    const turn = await fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, stream: realStream });

    expect(turn.fileId).toBe(imageFileId);
    expect(fixture.paths.filter((path) => path.includes("/files?"))).toHaveLength(3);
    // The measured interval, and the same one between every poll.
    expect(fixture.waits).toEqual([2_000, 2_000]);
  });

  test("a ready non-image file is not mistaken for the image", async () => {
    const fixture = await imageHarness({
      requestBody: imageRequest(),
      respond: (path, poll) => {
        if (path.includes("/files?")) {
          const notes = {
            file_id: "file-notes",
            file_name: "notes.txt",
            mime_type: "text/plain",
            file_size_bytes: 128,
            library_file_category: "file",
            state: "ready",
          };
          return { ok: true, status: 200, body: poll < 1 ? library(notes) : library(notes, readyImage()) };
        }
        if (path.endsWith("/download")) return { ok: true, status: 200, body: { download_url: signedUrl } };
        return { ok: true, status: 200, body: { mapping: {} } };
      },
    });
    const turn = await fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, stream: realStream });
    expect(turn.fileId).toBe(imageFileId);
    expect(turn.fileName).toBe("generated-image.png");
  });

  test("the pre-send baseline keeps a continued thread from returning its previous image", async () => {
    const previous = readyImage("file-previous", 12);
    const fresh = readyImage("file-fresh", 12);
    const fixture = await imageHarness({
      requestBody: imageRequest({ conversation: streamConversation }),
      // The thread already held a ready image before the send, so without the baseline the very first
      // poll would answer with it: a real PNG, from the right conversation, drawn for another prompt.
      respond: (path, poll) => {
        if (path.includes("/files?")) {
          return { ok: true, status: 200, body: poll === 0 ? library(previous) : library(previous, fresh) };
        }
        if (path.endsWith("/download")) return { ok: true, status: 200, body: { download_url: signedUrl } };
        return { ok: true, status: 200, body: { mapping: {} } };
      },
      download: () => new Uint8Array(12),
    });
    const turn = await fixture.browser.askForImage("another crane", {
      conversation: streamConversation,
      maxBytes: 4_000_000,
      stream: realStream,
    });

    expect(turn.fileId).toBe("file-fresh");
    // The baseline read happened before the composer was driven, which is the only ordering that works.
    expect(fixture.paths[0]).toBe(`/backend-api/conversations/${streamConversation}/files?limit=200`);
  });

  test("a refusal is reported in the model's own words rather than as a timeout", async () => {
    const refusal =
      'data: {"p":"","o":"add","v":{"message":{"id":"m1","author":{"role":"assistant"},"recipient":"all",' +
      '"content":{"content_type":"text","parts":["I can\'t create that image."]},"metadata":{}}}}\n\n' +
      `data: {"type":"conversation_detail_metadata","conversation_id":"${streamConversation}"}\n\n` +
      "data: [DONE]\n";
    const fixture = await imageHarness({
      requestBody: imageRequest(),
      responseBody: () => refusal,
      respond: (path) => {
        if (path.includes("/files?")) return { ok: true, status: 200, body: library() };
        return { ok: true, status: 200, body: {} };
      },
    });
    await expect(
      fixture.browser.askForImage("something refused", { maxBytes: 4_000_000, timeoutMs: 40, stream: realStream }),
    ).rejects.toThrow("ChatGPT answered without generating an image: I can't create that image.");
  });

  test("a turn that drew nothing and said nothing names the elapsed time and where to look", async () => {
    const fixture = await imageHarness({
      requestBody: imageRequest(),
      respond: (path) => {
        if (path.includes("/files?")) return { ok: true, status: 200, body: library() };
        return { ok: true, status: 200, body: {} };
      },
    });
    await expect(
      fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, timeoutMs: 40, stream: realStream }),
    ).rejects.toThrow(
      new RegExp(`generated no image within \\d+s\\..*https://chatgpt\\.com/c/${streamConversation}`, "s"),
    );
  });

  test("an image above the byte limit is refused before it is fetched", async () => {
    const fixture = await imageHarness({ requestBody: imageRequest() });
    await expect(fixture.browser.askForImage("a crane", { maxBytes: 1_000, stream: realStream })).rejects.toThrow(
      `The generated image is ${imageBytes} bytes, above the 1000-byte limit, so it was not fetched.`,
    );
    // The download hop never ran, so a pathological file costs one library read and no transfer.
    expect(fixture.paths.some((path) => path.endsWith("/download"))).toBe(false);
    expect(fixture.paths).not.toContain(signedUrl);
  });

  test("a transfer shorter than the library promised fails instead of writing a broken PNG", async () => {
    const fixture = await imageHarness({
      requestBody: imageRequest(),
      download: () => new Uint8Array(4),
    });
    await expect(fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, stream: realStream })).rejects.toThrow(
      `The generated image arrived as 4 bytes but the library reported ${imageBytes}. Nothing was written.`,
    );
  });

  test("dimensions are decoration: a conversation detail that fails still yields the image", async () => {
    const fixture = await imageHarness({
      requestBody: imageRequest(),
      respond: (path) => {
        if (path.includes("/files?")) return { ok: true, status: 200, body: library(readyImage(imageFileId, 12)) };
        if (path.endsWith("/download")) return { ok: true, status: 200, body: { download_url: signedUrl } };
        return { ok: false, status: 500, body: {} };
      },
      download: () => new Uint8Array(12),
    });
    const turn = await fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, stream: realStream });
    expect(turn.width).toBeUndefined();
    expect(turn.height).toBeUndefined();
    expect(turn.bytes).toBe(12);
  });

  test("dimensions come from the mapping node whose asset pointer names the file", async () => {
    const fixture = await imageHarness({
      requestBody: imageRequest(),
      respond: (path) => {
        if (path.includes("/files?")) return { ok: true, status: 200, body: library(readyImage(imageFileId, 12)) };
        if (path.endsWith("/download")) return { ok: true, status: 200, body: { download_url: signedUrl } };
        return {
          ok: true,
          status: 200,
          body: {
            mapping: {
              other: { message: { content: { parts: ["text, not a part object"] } } },
              node: {
                message: {
                  content: {
                    parts: [
                      {
                        content_type: "image_asset_pointer",
                        asset_pointer: `sediment://${imageFileId}`,
                        width: 1024,
                        height: 1536,
                      },
                    ],
                  },
                },
              },
            },
          },
        };
      },
      download: () => new Uint8Array(12),
    });
    const turn = await fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, stream: realStream });
    expect(turn.width).toBe(1024);
    expect(turn.height).toBe(1536);
  });

  test("more than one fresh image is reported, not silently dropped", async () => {
    const fixture = await imageHarness({
      requestBody: imageRequest(),
      respond: (path) => {
        if (path.includes("/files?")) {
          return { ok: true, status: 200, body: library(readyImage("file-a", 12), readyImage("file-b", 12)) };
        }
        if (path.endsWith("/download")) return { ok: true, status: 200, body: { download_url: signedUrl } };
        return { ok: true, status: 200, body: { mapping: {} } };
      },
      download: () => new Uint8Array(12),
    });
    const turn = await fixture.browser.askForImage("two cranes", { maxBytes: 4_000_000, stream: realStream });
    expect(turn.fileId).toBe("file-a");
    expect(turn.additional).toEqual([{ fileId: "file-b", fileName: "generated-image.png", bytes: 12 }]);
    // Only the first was fetched: `--out` names one file.
    expect(fixture.paths.filter((path) => path === signedUrl)).toHaveLength(1);
  });

  test("a turn landing in a thread other than the one requested is an error, not an image", async () => {
    const fixture = await imageHarness({ requestBody: imageRequest({ conversation: "actual-thread" }) });
    await expect(
      fixture.browser.askForImage("a crane", {
        conversation: "wanted-thread",
        maxBytes: 4_000_000,
        stream: realStream,
      }),
    ).rejects.toThrow("ChatGPT sent this turn to conversation actual-thread, not the requested wanted-thread.");
  });

  test("a stream naming no conversation fails before any poll", async () => {
    const fixture = await imageHarness({
      requestBody: imageRequest(),
      responseBody: () => "data: [DONE]\n",
    });
    await expect(fixture.browser.askForImage("a crane", { maxBytes: 4_000_000, stream: realStream })).rejects.toThrow(
      /did not report which conversation the image turn opened/,
    );
    expect(fixture.paths).toEqual([]);
  });

  test("conversationFileIds reports every id the thread holds, ready or not", async () => {
    const fixture = await imageHarness({
      requestBody: imageRequest(),
      respond: () => ({
        ok: true,
        status: 200,
        body: library(readyImage("file-ready", 12), { file_id: "file-arriving", state: "processing" }),
      }),
    });
    // Both, because the baseline's job is to exclude what was already there — including a file that has
    // not finished arriving and would otherwise turn ready mid-poll and be mistaken for this turn's.
    await expect(fixture.browser.conversationFileIds("abc")).resolves.toEqual(new Set(["file-ready", "file-arriving"]));
  });
});
