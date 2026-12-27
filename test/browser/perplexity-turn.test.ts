import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { BrowserContext } from "playwright";
import {
  composerContent,
  composerFiles,
  composerMismatch,
  composerModes,
  conversationFromUrl,
  pasteText,
  PerplexityBrowser,
  readAccount,
  readPath,
  readRequest,
  removeComposerFiles,
  type PerplexityLimits,
  type PerplexityRead,
} from "@/browser/perplexity.ts";
import type { Config } from "@/core/config.ts";
import { MiniEdithError } from "@/core/errors.ts";
import type { AssistantUpload } from "@/services/assistant/frames.ts";

const origin = "https://www.perplexity.ai";
const conversation = "what-is-the-capital-of-Ab12c";
const elsewhere = "https://example.test";
const secret = "sensitive-session-material";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "mini-edith-perplexity-turn-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const never = new Promise<never>(() => undefined);

interface FakeOptions {
  /** `undefined` for no answer, and "hangs" for a request that never settles. */
  signedIn?: boolean | undefined | "hangs";
  /** "hangs" for a title that never comes. */
  title?: string;
  composerShown?: boolean;
  /** Text and files an earlier use of the page left behind. */
  text?: string;
  files?: string[];
  /** What the backspace key and the Remove buttons leave in place. */
  sticky?: "text" | "files";
  noComposerHolder?: boolean;
  /** The names of the pressed mode buttons; `[]` when the page shows none. */
  modes?: string[];
  /** What the editor makes of a pasted text, and the composer of the given files. */
  take?: (text: string) => string;
  takeFiles?: (names: string[]) => string[];
  uploading?: boolean;
  /** The composer shows the files only after this long. */
  filesAfterMs?: number;
  /** Runs while the Submit button is waited for, as a late script could. */
  beforeClick?: (state: State) => void;
  refuseClick?: boolean;
  refuseTrial?: boolean;
  refuseGoto?: boolean;
  /** The browser ends while mini-edith waits between two looks at the page. */
  crash?: boolean;
  /** Where a page load ends up; by default where it was sent. */
  land?: (url: string) => string;
  menu?: string[];
  /** What the model button shows after a choice; by default the chosen entry. */
  shownModel?: string;
  responseUrl?: string;
  responseStatus?: number;
  responseHeaders?: Record<string, string>;
  /** The page cancels its own stream once the answer is whole, so by default the request ends as a failed one. */
  stream?: "hangs" | "ends" | "another request ends";
  /** The request never gets a response. */
  noResponse?: boolean;
  /** What the page reports while the answer is waited for. */
  gone?: "domcontentloaded" | "close" | "crash";
  /** Where the page is after a send. */
  sentUrl?: string;
  read?: { status: number; body?: string } | "hangs";
}

interface State {
  url: string;
  text: string;
  files: string[];
  modes: string[];
  clicks: number;
  pastes: number;
  removals: number;
  model: string;
  uploads: { name: string; mimeType: string; buffer: Buffer }[];
  sent: { text: string; files: string[] }[];
  visited: string[];
  reads: unknown[];
}

const quick: PerplexityLimits = {
  composerMs: 20,
  sessionMs: 20,
  entryMs: 20,
  uploadMs: 20,
  readMs: 20,
  conversationMs: 20,
  closeMs: 20,
};

/** A page that keeps one composer and counts every real click on Submit. */
async function open(options: FakeOptions = {}, limits: Partial<PerplexityLimits> = {}) {
  const state: State = {
    url: "about:blank",
    text: options.text ?? "",
    files: [...(options.files ?? [])],
    modes: options.modes ?? ["Search"],
    clicks: 0,
    pastes: 0,
    removals: 0,
    model: "Model",
    uploads: [],
    sent: [],
    visited: [],
    reads: [],
  };
  const logs: unknown[] = [];
  const raw = () => new Error(`page.evaluate failed: cookie: ${secret}`);
  const listeners = new Map<string, Set<(request: { url(): string }) => void>>();
  const emit = (event: string, url = `${origin}/rest/sse/perplexity_ask`) =>
    listeners.get(event)?.forEach((listener) => listener({ url: () => url }));
  const composer = {
    waitFor: async () => {
      if (options.composerShown === false) throw raw();
    },
    focus: async () => undefined,
    evaluate: async (body: unknown, argument?: { text: string; origin: string }) => {
      if (body === composerContent) return state.text;
      if (body === composerModes) return state.modes;
      if (body === composerFiles) {
        if (options.noComposerHolder) throw raw();
        return { names: [...state.files], busy: options.uploading === true && state.files.length > 0 };
      }
      if (body === removeComposerFiles) {
        state.removals += 1;
        if (options.sticky !== "files") state.files = [];
        return undefined;
      }
      if (body !== pasteText || !argument) throw raw();
      if (new URL(state.url).origin !== argument.origin) throw raw();
      state.pastes += 1;
      state.text += (options.take ?? ((text: string) => text))(argument.text);
      return undefined;
    },
  };
  const submit = {
    click: async ({ trial }: { trial?: boolean }) => {
      if (trial) {
        options.beforeClick?.(state);
        if (options.refuseTrial) throw raw();
        return;
      }
      state.clicks += 1;
      if (options.refuseClick) throw raw();
      state.sent.push({ text: state.text, files: [...state.files] });
      state.url = options.sentUrl ?? `${origin}/session/${conversation}`;
      // The site changes its address after a send without loading a document.
      emit("framenavigated");
      if (options.gone) setTimeout(() => emit(options.gone ?? ""), 5);
    },
  };
  const modelButton = { click: async () => undefined, innerText: async () => options.shownModel ?? state.model };
  const entry = (index: number) => ({
    waitFor: async ({ state: wanted }: { state: string }) => {
      if (wanted === "visible" && !options.menu) throw raw();
    },
    click: async () => void (state.model = options.menu?.[index] ?? ""),
  });
  const fileInput = {
    setInputFiles: async (files: State["uploads"]) => {
      state.uploads.push(...files);
      const names = files.map((file) => file.name);
      const show = () => state.files.push(...(options.takeFiles ?? ((given: string[]) => given))(names));
      if (options.filesAfterMs === undefined) show();
      else setTimeout(show, options.filesAfterMs);
    },
  };
  const absent = { isVisible: async () => false };
  const page = {
    isClosed: () => false,
    url: () => state.url,
    title: async () => (options.title === "hangs" ? never : (options.title ?? "Perplexity")),
    goto: async (url: string) => {
      if (options.refuseGoto) throw raw();
      state.visited.push(url);
      state.url = (options.land ?? ((given: string) => given))(url);
    },
    evaluate: async (body: unknown, argument: unknown) => {
      if (body === readAccount) {
        if (options.signedIn === "hangs") return never;
        return "signedIn" in options ? options.signedIn : true;
      }
      if (body !== readPath) throw raw();
      state.reads.push(argument);
      if (!options.read) throw raw();
      return options.read === "hangs" ? never : { body: "", ...options.read };
    },
    locator: (selector: string) => ({
      first: () => {
        if (selector.includes("textbox")) return composer;
        if (selector.includes("Submit")) return submit;
        if (selector.includes('"Model"')) return modelButton;
        if (selector.includes("menuitem")) return entry(0);
        return selector.includes("file") ? fileInput : absent;
      },
      nth: entry,
      allInnerTexts: async () => options.menu ?? [],
    }),
    keyboard: {
      press: async (key: string) => void (key === "Backspace" && options.sticky !== "text" && (state.text = "")),
    },
    waitForTimeout: async () => {
      if (options.crash) throw raw();
      await new Promise((resolve) => setTimeout(resolve, 1));
    },
    waitForResponse: async (accepts: (response: unknown) => boolean) => {
      const end = options.stream === "ends" ? "requestfinished" : "requestfailed";
      if (options.noResponse) {
        if (options.stream !== "hangs") setTimeout(() => emit(end), 1);
        return never;
      }
      const response = {
        url: () => options.responseUrl ?? `${origin}/rest/sse/perplexity_ask`,
        status: () => options.responseStatus ?? 200,
        headers: () => options.responseHeaders ?? {},
        ok: () => (options.responseStatus ?? 200) === 200,
        finished: async () => never,
      };
      if (!accepts(response)) throw raw();
      if (options.stream !== "hangs") {
        const url = options.stream === "another request ends" ? `${origin}/rest/user/settings` : response.url();
        setTimeout(() => emit(end, url), 1);
      }
      return response;
    },
    on: (event: string, listener: (request: { url(): string }) => void) => {
      listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
    },
    off: (event: string, listener: (request: { url(): string }) => void) => {
      listeners.get(event)?.delete(listener);
    },
  };
  const context = { pages: () => [page], once: () => undefined, close: async () => undefined };
  const browser = new PerplexityBrowser(
    { perplexityProfile: join(directory, "perplexity-browser"), browser: {} } as Config,
    { log: (entry: unknown) => void logs.push(entry) },
    async () => context as unknown as BrowserContext,
    { acquire: async () => ({ release: async () => undefined }) },
    undefined,
    { ...quick, ...limits },
  );
  const started = await browser.start().then(
    () => undefined,
    (error: unknown) => error,
  );
  const listening = () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0);
  return { browser, state, logs, listening, started };
}

const rejection = (promise: Promise<unknown>): Promise<MiniEdithError> =>
  promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => error as MiniEdithError,
  );

const upload = (name: string): AssistantUpload => ({ name, mimeType: "text/plain", buffer: Buffer.from(name) });
const nothingSent = "Nothing was sent.";

describe("a Perplexity turn", () => {
  test("submits the prompt once, exactly as given, and names the conversation", async () => {
    const { browser, state } = await open();
    const prompt = "# Title\n\n\tindented  twice\n- item @here /now\nlast";
    const result = await browser.ask(prompt, { files: [] });
    expect(result.conversation).toBe(conversation);
    expect(state.sent).toEqual([{ text: prompt, files: [] }]);
    expect(state.clicks).toBe(1);
  });

  test("sends exactly the files the prompt names", async () => {
    const { browser, state } = await open();
    await browser.ask("hello", { files: [upload("a.txt"), upload("b.txt")] });
    expect(state.uploads.map(({ name, buffer }) => [name, buffer.toString()])).toEqual([
      ["a.txt", "a.txt"],
      ["b.txt", "b.txt"],
    ]);
    expect(state.sent).toEqual([{ text: "hello", files: ["a.txt", "b.txt"] }]);
  });

  test("waits for files that take a moment to appear", async () => {
    const { browser, state } = await open({ filesAfterMs: 30 }, { uploadMs: 5_000 });
    await browser.ask("hello", { files: [upload("a.txt")] });
    expect(state.sent).toEqual([{ text: "hello", files: ["a.txt"] }]);
  });

  test("chooses the model by its whole name, not by how the name begins", async () => {
    const menu = ["Claude Sonnet 5.5 Thinking", "Claude Sonnet 5\nFast", "Claude Sonnet 5.5\nPro"];
    const { browser, state } = await open({ menu });
    await browser.ask("hello", { files: [], model: "Claude Sonnet 5.5" });
    expect(state.model).toBe("Claude Sonnet 5.5\nPro");
    expect(state.clicks).toBe(1);
  });

  const files = [upload("a.txt")];
  /** Every reason to hold a prompt back: the page, what is asked of it, and what the refusal says. */
  const withheld: [string, FakeOptions, Partial<Parameters<PerplexityBrowser["ask"]>[1]>, string][] = [
    ["the composer changed the text", { take: (text) => text.slice(0, -2) }, {}, "did not take the prompt as given"],
    // Compared before the button is waited for, which an empty composer never offers.
    ["the composer took nothing", { take: () => "", refuseTrial: true }, {}, "did not take the prompt as given"],
    ["the text changed late", { beforeClick: (state) => (state.text += "!") }, {}, "did not take the prompt as given"],
    ["earlier text stays", { text: "old", sticky: "text" }, {}, "still holds earlier text"],
    ["no Submit button appears", { refuseTrial: true }, {}, "did not offer its Submit button"],
    ["no composer appears", { composerShown: false }, {}, "composer did not appear"],
    ["the page is signed out", { signedIn: false }, {}, "is not signed in"],
    ["the session read gives no answer", { signedIn: undefined }, {}, "did not say whether"],
    ["the session read never ends", { signedIn: "hangs" }, {}, "did not say whether"],
    ["a bot check is shown", { title: "Just a moment..." }, {}, "bot check"],
    ["the time is up", {}, { timeoutMs: 0 }, "timeout passed before the prompt could be sent"],
    ["the page moves before the click", { beforeClick: (state) => (state.url = elsewhere) }, {}, "no longer on"],
    ["a file was left behind", { files: ["secret.txt"] }, {}, "did not name: secret.txt"],
    ["a file was left beside a named one", { files: ["secret.txt"] }, { files }, "did not name: secret.txt"],
    // Its name alone would pass for the prompt's own file.
    ["an older file has the same name", { files: ["a.txt"], takeFiles: () => [] }, { files }, "did not name: a.txt"],
    ["a file appears late", { beforeClick: (state) => state.files.push("x.txt") }, {}, "did not name: x.txt"],
    [
      "a file goes missing late",
      { beforeClick: (state) => (state.files = []) },
      { files },
      "did not take the attached",
    ],
    ["a file is not taken", { takeFiles: () => [] }, { files }, "did not take the attached file a.txt"],
    ["a file is taken twice", { takeFiles: (names) => [...names, ...names] }, { files }, "did not name: a.txt"],
    ["an upload does not finish", { uploading: true }, { files }, "did not finish uploading"],
    [
      "one of two files with the same name is not taken",
      { takeFiles: (names) => names.slice(1) },
      { files: [...files, ...files] },
      "did not take the attached file a.txt",
    ],
    ["the composer is set to Computer", { modes: ["Computer"] }, {}, "is in Computer mode"],
    ["the composer is set to Deep Research", { modes: ["Deep Research"] }, {}, "is in Deep Research mode"],
    ["two modes are chosen", { modes: ["Search", "Computer"] }, {}, "is in Search and Computer mode"],
    ["no mode is shown", { modes: [] }, {}, "mode of Perplexity's composer could not be read"],
    ["the chosen mode has no name", { modes: [""] }, {}, "mode of Perplexity's composer could not be read"],
    ["the mode changes late", { beforeClick: (state) => (state.modes = ["Computer"]) }, {}, "is in Computer mode"],
    ["the composer's files cannot be read", { noComposerHolder: true }, {}, "files in Perplexity's composer could not"],
    ["no menu opens", {}, { model: "GLM 5.3" }, "model menu did not take GLM 5.3"],
    ["the menu lacks the model", { menu: ["GLM 5.30"] }, { model: "GLM 5.3" }, "did not take GLM 5.3"],
    ["the button shows another model", { menu: ["A"], shownModel: "B" }, { model: "A" }, "did not take A"],
  ];
  test.each(withheld)("sends nothing when %s", async (_reason, options, extra, message) => {
    const { browser, state } = await open(options);
    const error = await rejection(browser.ask("hello", { files: [], ...extra }));
    expect(error).toBeInstanceOf(MiniEdithError);
    expect(error.message).toContain(message);
    expect(error.message).toContain("Nothing was sent");
    expect(state.clicks).toBe(0);
  });

  test("does not paste where an earlier text stays, or once the page is elsewhere", async () => {
    const stuck = await open({ text: "old", sticky: "text" });
    await rejection(stuck.browser.ask("hello", { files: [] }));
    expect(stuck.state).toMatchObject({ pastes: 0, text: "old" });
    const moved = await open();
    moved.state.url = `${elsewhere}/`;
    const error = await rejection(moved.browser.ask("hello", { files: [] }));
    expect(error.message).toContain("could not be entered");
    expect(moved.state).toMatchObject({ pastes: 0, clicks: 0, removals: 0 });
  });

  test("neither pastes nor uploads in another mode than Search", async () => {
    const { browser, state } = await open({ modes: ["Computer"] });
    await rejection(browser.ask("hello", { files: [upload("a.txt")] }));
    expect(state).toMatchObject({ pastes: 0, uploads: [], clicks: 0 });
  });

  test("refuses at once when the page goes elsewhere after the paste", async () => {
    for (const url of [`${elsewhere}/`, `${origin}/session/${conversation}`]) {
      const move = (state: State) => (state.url = url);
      const { browser, state } = await open({ refuseTrial: true, beforeClick: move }, { uploadMs: 60_000 });
      const error = await rejection(browser.ask("hello", { files: [] }));
      expect(error.message).toStartWith("The page moved on after the prompt was entered. Nothing was sent");
      expect(state.clicks).toBe(0);
    }
  });

  test("sends when the page's title cannot be read, and does not wait for it", async () => {
    const { browser, state } = await open({ title: "hangs" });
    await browser.ask("hello", { files: [] });
    expect(state.clicks).toBe(1);
  });

  test("a refusal empties the composer, so its files do not go out with the next prompt", async () => {
    const { browser, state } = await open({ files: ["secret.txt"], text: "old" });
    const error = await rejection(browser.ask("hello", { files: [] }));
    expect(error.message).toEndWith(nothingSent);
    expect(state).toMatchObject({ text: "", files: [] });
    await browser.ask("hello", { files: [] });
    expect(state.sent).toEqual([{ text: "hello", files: [] }]);
  });

  test("a refusal says when the composer could not be emptied, and the next prompt is refused too", async () => {
    const { browser, state } = await open({ files: ["secret.txt"], sticky: "files" });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const error = await rejection(browser.ask("hello", { files: [] }));
      expect(error.message).toEndWith("Nothing was sent, but the composer could not be cleared.");
    }
    expect(state.clicks).toBe(0);
  });

  /** Everything that can go wrong once the one click was made. */
  const afterClick: [string, FakeOptions, string, string][] = [
    ["the click fails", { refuseClick: true }, "UPSTREAM_ERROR", "could not be clicked"],
    ["the allowance is used up", { responseStatus: 429 }, "PERPLEXITY_LIMIT_REACHED", "HTTP 429"],
    ["Perplexity refuses", { responseStatus: 500 }, "UPSTREAM_ERROR", "refused the prompt (HTTP 500)"],
    [
      "another origin answers",
      { responseUrl: `${elsewhere}/rest/sse/perplexity_ask` },
      "UPSTREAM_ERROR",
      "did not finish",
    ],
    [
      "a bot check answers",
      { responseStatus: 403, responseHeaders: { "cf-mitigated": "challenge" } },
      "UPSTREAM_ERROR",
      "behind a bot check",
    ],
    ["another request is answered", { responseUrl: `${origin}/rest/other` }, "UPSTREAM_ERROR", "did not finish"],
    ["the answer never ends", { stream: "hangs" }, "UPSTREAM_ERROR", "did not finish answering"],
    ["only another request ends", { stream: "another request ends" }, "UPSTREAM_ERROR", "did not finish answering"],
    ["no conversation is named", { sentUrl: `${origin}/` }, "UPSTREAM_ERROR", "never named the conversation"],
    [
      "the page ends elsewhere",
      { sentUrl: `${elsewhere}/search/${conversation}` },
      "UPSTREAM_ERROR",
      "never named the conversation",
    ],
  ];
  test.each(afterClick)(
    "clicks once and says the prompt may be out when %s",
    async (_reason, options, code, message) => {
      const { browser, state } = await open(options);
      const error = await rejection(browser.ask("hello", { files: [], timeoutMs: 200 }));
      expect(error.code).toBe(code as MiniEdithError["code"]);
      expect(error.message).toContain(message);
      expect(error.message).toEndWith("The prompt may have been sent; check Perplexity before rerunning it.");
      expect(state.clicks).toBe(1);
    },
  );

  const lost: [string, FakeOptions, string][] = [
    [
      "loads another document before a response",
      { noResponse: true, stream: "hangs", gone: "domcontentloaded" },
      "gone",
    ],
    ["closes before a response", { noResponse: true, stream: "hangs", gone: "close" }, "gone"],
    ["crashes before a response", { noResponse: true, stream: "hangs", gone: "crash" }, "gone"],
    ["loads another document during the answer", { stream: "hangs", gone: "domcontentloaded" }, "gone"],
    ["closes during the answer", { stream: "hangs", gone: "close" }, "gone"],
    ["crashes during the answer", { stream: "hangs", gone: "crash" }, "gone"],
    ["loses the request before a response", { noResponse: true }, "request"],
  ];
  test.each(lost)("stops waiting for the answer at once when the page %s", async (_reason, options, what) => {
    const { browser, state, listening } = await open(options);
    // Far beyond the test's own time limit.
    const error = await rejection(browser.ask("hello", { files: [], timeoutMs: 60_000 }));
    expect(error.message).toBe(
      (what === "gone"
        ? "The page was reloaded or closed before Perplexity had answered."
        : "The request to Perplexity ended without an answer.") +
        " The prompt may have been sent; check Perplexity before rerunning it.",
    );
    expect(state.clicks).toBe(1);
    expect(listening()).toBe(0);
  });

  test("never repeats what the browser said when it ends in the middle of a turn", async () => {
    const before = await open({ crash: true, uploading: true });
    const after = await open({ crash: true, sentUrl: `${origin}/` });
    const errors = [
      await rejection(before.browser.ask("hello", { files: [upload("a.txt")] })),
      await rejection(after.browser.ask("hello", { files: [] })),
    ];
    expect([before.state.clicks, after.state.clicks]).toEqual([0, 1]);
    for (const error of errors) expect(error.message).toStartWith("The Perplexity page did not respond as expected.");
    expect(Bun.inspect(errors)).not.toContain(secret);
  });

  test("takes the end of the stream either way, and stops listening", async () => {
    const { browser, listening } = await open({ stream: "ends" });
    expect((await browser.ask("hello", { files: [] })).conversation).toBe(conversation);
    expect(listening()).toBe(0);
  });
});

describe("opening a Perplexity conversation", () => {
  const cases: [string, FakeOptions, string | undefined, string][] = [
    ["a missing conversation", { land: () => `${origin}/` }, conversation, "did not land on conversation"],
    ["an old one in place of a new one", { land: () => `${origin}/session/${conversation}` }, undefined, "an earlier"],
    ["a signed-out page", { signedIn: false }, conversation, "is not signed in"],
    ["a bot check", { title: "Just a moment..." }, undefined, "bot check"],
  ];
  test.each(cases)("refuses %s", async (_what, options, target, message) => {
    const { browser } = await open(options);
    expect((await rejection(browser.open(target))).message).toContain(message);
  });

  test("lands on the one asked for, or on a new one", async () => {
    const { browser, state } = await open();
    await browser.open(conversation);
    await browser.open();
    expect(state.visited.slice(-2)).toEqual([`${origin}/session/${conversation}`, origin]);
  });
});

describe("Perplexity reads", () => {
  test("may only reach the named endpoints on Perplexity's origin", async () => {
    expect(readRequest({ kind: "models" })).toEqual({ path: "/rest/models/config/v2" });
    const { path } = readRequest({ kind: "conversation", id: conversation, cursor: "a&b=/c" });
    const url = new URL(path, origin);
    expect(url.pathname).toBe(`/rest/thread/${conversation}`);
    expect(url.searchParams.get("cursor")).toBe("a&b=/c");
    for (const id of ["../user/settings", "a/b/c/d/e/f", "abcdefgh?x=1", "abcdefgh%2f..", "short"]) {
      expect(() => readRequest({ kind: "conversation", id })).toThrow("Invalid Perplexity conversation id");
    }
    const { browser, state } = await open({ read: { status: 200, body: "[]" } });
    expect(await browser.read({ kind: "conversations", limit: 20, offset: 0 })).toEqual([]);
    expect(state.reads).toMatchObject([{ path: "/rest/thread/list_ask_threads", origin }]);
  });

  test("goes back to Perplexity first when the page is elsewhere", async () => {
    const { browser, state } = await open({ read: { status: 200, body: "{}" } });
    state.url = elsewhere;
    await browser.read({ kind: "models" });
    expect(state.visited).toEqual([origin, origin]);
  });

  const failures: [string, FakeOptions, string, string][] = [
    ["a missing conversation", { read: { status: 404 } }, "NOT_FOUND", "HTTP 404"],
    ["a signed-out session", { read: { status: 401 }, signedIn: false }, "PERPLEXITY_SIGNED_OUT", "not signed in"],
    ["a refusal of a signed-in session", { read: { status: 403 } }, "UPSTREAM_ERROR", "HTTP 403"],
    ["a reply that is not JSON", { read: { status: 200, body: "<html>" } }, "UPSTREAM_ERROR", "was not JSON"],
    ["a read that never ends", { read: "hangs" }, "UPSTREAM_ERROR", "got no answer"],
  ];
  test.each(failures)("names %s", async (_what, options, code, message) => {
    const { browser } = await open(options);
    const error = await rejection(browser.read({ kind: "models" }));
    expect(error.code).toBe(code as MiniEdithError["code"]);
    expect(error.message).toContain(message);
  });

  test("does not call the page signed in without an answer, and does not wait for one forever", async () => {
    for (const signedIn of [false, undefined, "hangs"] as const) {
      expect(await (await open({ signedIn })).browser.signedIn()).toBe(false);
    }
    expect(await (await open()).browser.signedIn()).toBe(true);
  });

  test("names a conversation only from Perplexity's own address", () => {
    expect(conversationFromUrl(`${origin}/search/${conversation}?a=b`)).toBe(conversation);
    expect(conversationFromUrl(`${origin}/session/${conversation}`)).toBe(conversation);
    expect(conversationFromUrl(`${origin}/computer/tasks/${conversation}`)).toBeUndefined();
    expect(conversationFromUrl(`${origin}/search/new/${conversation}`)).toBeUndefined();
    expect(conversationFromUrl(`${elsewhere}/search/${conversation}`)).toBeUndefined();
    expect(conversationFromUrl("about:blank")).toBeUndefined();
  });
});

describe("the functions that run in Perplexity's page", () => {
  const globals = ["location", "fetch", "DataTransfer", "ClipboardEvent"] as const;
  const originals = globals.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const put = (name: string, value: unknown) =>
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  afterEach(() => {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  function page(at: string, answer: { ok?: boolean; status?: number; body?: unknown } = {}) {
    const requests: { path: string; init: RequestInit }[] = [];
    put("location", { origin: at });
    put("fetch", async (path: string, init: RequestInit) => {
      requests.push({ path, init });
      return {
        ok: answer.ok ?? true,
        status: answer.status ?? 200,
        json: async () => answer.body,
        text: async () => JSON.stringify(answer.body),
      };
    });
    return requests;
  }

  test("ask nothing of another origin", async () => {
    const requests = page(elsewhere, { body: { user: {} } });
    expect(await readAccount({ origin, timeoutMs: 50 })).toBeUndefined();
    expect(await readPath({ origin, path: "/rest/x", timeoutMs: 50 })).toEqual({ status: 0, body: "" });
    expect(requests).toEqual([]);
    expect(() => pasteText({ focus: () => undefined } as never, { text: "hello", origin })).toThrow("another origin");
  });

  test("follow no redirect and give up in time", async () => {
    const requests = page(origin, { body: {} });
    await readAccount({ origin, timeoutMs: 5 });
    await readPath({ origin, path: "/rest/x", body: "{}", timeoutMs: 5 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requests.map(({ path, init }) => [path, init.method, init.redirect, init.signal?.aborted])).toEqual([
      ["/api/auth/session", undefined, "error", true],
      ["/rest/x", "POST", "error", true],
    ]);
  });

  test("tell an account, no account, and no answer apart", async () => {
    page(origin, { body: { user: { id: "x" } } });
    expect(await readAccount({ origin, timeoutMs: 50 })).toBe(true);
    page(origin, { body: {} });
    expect(await readAccount({ origin, timeoutMs: 50 })).toBe(false);
    page(origin, { ok: false, status: 500 });
    expect(await readAccount({ origin, timeoutMs: 50 })).toBeUndefined();
    expect(await readPath({ origin, path: "/rest/x", timeoutMs: 50 })).toEqual({ status: 500, body: "" });
  });

  test("see only the files of the composer itself", () => {
    const clicked: string[] = [];
    const button = (label: string) => ({ getAttribute: () => label, click: () => clicked.push(label) });
    const buttons = [button("Remove a.txt"), button("Remove my notes.txt")];
    let busy: unknown = null;
    const holder = { querySelectorAll: () => buttons, querySelector: () => busy };
    const asked: string[] = [];
    const composer = { closest: (selector: string) => (asked.push(selector), holder) } as never;
    expect(composerFiles(composer)).toEqual({ names: ["a.txt", "my notes.txt"], busy: false });
    busy = {};
    expect(composerFiles(composer).busy).toBe(true);
    removeComposerFiles(composer);
    expect(clicked).toEqual(["Remove a.txt", "Remove my notes.txt"]);
    expect(new Set(asked)).toEqual(new Set(["[data-composer]"]));
    expect(() => composerFiles({ closest: () => null } as never)).toThrow("no composer");
  });

  test("reads the pressed mode buttons of the composer's own holder", () => {
    const asked: string[] = [];
    const named = (label: string | null) => ({ getAttribute: () => label });
    const holder = { querySelectorAll: (selector: string) => (asked.push(selector), [named("Search"), named(null)]) };
    const composer = { closest: (selector: string) => (asked.push(selector), holder) } as unknown as HTMLElement;
    expect(composerModes(composer)).toEqual(["Search", ""]);
    expect(asked).toEqual(["[data-composer]", '[data-command-menu-control] button[aria-pressed="true"]']);
    expect(composerModes({ closest: () => null } as never)).toEqual([]);
  });
});

describe("Perplexity secrecy", () => {
  test("no failure or log line repeats what Playwright said", async () => {
    const reads: PerplexityRead = { kind: "models" };
    const failures: unknown[] = [];
    const logs: unknown[] = [];
    for (const options of [
      { refuseClick: true },
      { refuseTrial: true },
      { noComposerHolder: true },
      { stream: "ends" },
    ] satisfies FakeOptions[]) {
      const opened = await open(options);
      failures.push(
        await rejection(
          opened.browser.ask("hello", { files: [], model: undefined }).then(() => Promise.reject(new Error("ok"))),
        ),
      );
      failures.push(await rejection(opened.browser.read(reads)));
      logs.push(opened.logs);
    }
    const unreachable = await open({ refuseGoto: true });
    failures.push(unreachable.started);
    logs.push(unreachable.logs);
    expect(unreachable.started).toBeInstanceOf(MiniEdithError);
    expect(failures.every((error) => (error as Error).cause === undefined)).toBe(true);
    expect(Bun.inspect({ failures, logs }, { depth: 12 })).not.toContain(secret);
  });
});

describe("the composer", () => {
  const editor = (children: unknown[]) =>
    ({ __lexicalEditor: { getEditorState: () => ({ toJSON: () => ({ root: { children } }) }) } }) as never;

  test("is read from the editor's state, with anything that is not text marked", () => {
    expect(
      composerContent(
        editor([
          {
            type: "paragraph",
            children: [
              { type: "text", text: "a" },
              { type: "linebreak" },
              { type: "tab", text: "\t" },
              { type: "mention", text: "someone" },
            ],
          },
          { type: "paragraph", children: [] },
        ]),
      ),
    ).toBe("a\n\t\ufffc\n");
    expect(() => composerContent({} as never)).toThrow("no editor");
  });

  test("differs by a single character, but not by the form of a line break", () => {
    expect(composerMismatch("a\r\nb", "a\nb")).toBeUndefined();
    expect(composerMismatch("a  b", "a b")).toBeDefined();
    expect(composerMismatch("a\n", "a")).toBeDefined();
  });
});
