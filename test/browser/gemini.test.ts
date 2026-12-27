import { describe, expect, test } from "bun:test";
import type { Page } from "playwright";
import {
  composerMismatch,
  conversationFromUrl,
  GeminiBrowser,
  isUnusualTrafficPage,
  modelNameFromLabel,
  promptLetters,
  signInUrl,
} from "@/browser/gemini.ts";
import type { Config } from "@/core/config.ts";
import { MiniEdithError } from "@/core/errors.ts";
import type { GeminiUpload } from "@/services/gemini/daemon.ts";

describe("Gemini browser helpers", () => {
  test("names a picker label without its version", () => {
    expect(modelNameFromLabel("3.5 Flash-Lite")).toBe("flash-lite");
    expect(modelNameFromLabel("4 Hydrogen")).toBe("hydrogen");
    expect(modelNameFromLabel("3.1 Pro")).toBe("pro");
    expect(modelNameFromLabel(" 4 Flash Lite ")).toBe("flash-lite");
    expect(modelNameFromLabel("2.5.1 Deep Think")).toBe("deep-think");
    expect(modelNameFromLabel("Argon")).toBe("argon");
  });

  test("reads the conversation id from an app URL", () => {
    expect(conversationFromUrl("https://gemini.google.com/app/a100000000000001")).toBe("c_a100000000000001");
    expect(conversationFromUrl("https://gemini.google.com/app/a100000000000001?hl=vi")).toBe("c_a100000000000001");
    expect(conversationFromUrl("https://gemini.google.com/app")).toBeUndefined();
  });

  test("signs in on Google's own page and returns to Gemini", () => {
    expect(signInUrl).toBe("https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fgemini.google.com%2Fapp");
  });

  test("recognizes Google's unusual-traffic page", () => {
    expect(isUnusualTrafficPage("https://www.google.com/sorry/index?continue=https://gemini.google.com/app")).toBe(
      true,
    );
    expect(isUnusualTrafficPage("https://gemini.google.com/app")).toBe(false);
    expect(isUnusualTrafficPage("not a url")).toBe(false);
  });

  test("compares prompts on letters and digits only", () => {
    expect(promptLetters("Reply with: *pong*!\nThanks")).toBe("replywithpongthanks");
    expect(promptLetters("Réponse: ça va, señor")).toBe("réponseçavaseñor");
    expect(promptLetters("Réponse: ça va, señor".normalize("NFD"))).toBe("réponseçavaseñor");
  });
});

const conversation = "c_a100000000000003";

interface FakeGeminiOptions {
  /** What the composer holds when the turn starts, such as a draft Gemini restored. */
  draft?: string;
  /** The model's limit, past which the composer drops text. */
  limit?: number;
  /** An account without the rich editor, whose composer has only its Quill editor. */
  plain?: boolean;
  /** Changes the composer's text right after a write, like a page that loses or rewrites it. */
  afterWrite?: (text: string) => string;
  /** Hangs the page while the composer is written. */
  hang?: boolean;
  /** The composer's text can be written but not read back. */
  unreadable?: boolean;
  /** The composer keeps its text when it is cleared. */
  keepsText?: boolean;
  /** Previews in the composer after files were chosen; one per file by default. */
  previews?: number;
  /** Previews an earlier turn left behind. */
  leftPreviews?: number;
  uploadStatus?: number;
  uploadNeverEnds?: boolean;
  enterFails?: boolean;
  /** How long the page takes to accept the Enter, against the limit it was given. */
  enterAfterMs?: number;
  /** Gemini never answers. */
  silent?: boolean;
  /** How the page draws a sent prompt; as text by default. */
  draw?: (prompt: string) => string;
}

/** Tidies lists as Gemini's editor did when measured on Dec 26 2026, and keeps lines marked as plain text. */
function tidyLists(text: string): string {
  let nested = false;
  return text
    .split("\n")
    .map((line) => {
      if (line.startsWith("\u200b")) return line;
      const item = /^( *)([-*]) (.*)$/.exec(line);
      const indent = item && nested ? "  ".repeat(Math.ceil((item[1]?.length ?? 0) / 4)) : "";
      nested = item !== null;
      return item ? `${indent}- ${item[3]}` : line;
    })
    .join("\n");
}

/** A Gemini page as far as one turn touches it. `sent` records the composer's text at each Enter. */
function fakeGemini(options: FakeGeminiOptions = {}) {
  let held = options.draft ?? "";
  let previews = options.leftPreviews ?? 0;
  let onResponse: ((response: unknown) => void) | undefined;
  const sent: string[] = [];
  const state = { reloads: 0, uploads: 0 };
  const write = (text: string): void => {
    if (options.hang || (options.keepsText && text === "")) return;
    const kept = text.normalize("NFC").slice(0, options.limit ?? 1_000_000);
    const edited = options.plain ? kept : tidyLists(kept);
    held = text === "" ? "" : (options.afterWrite?.(edited) ?? edited);
  };
  const editor = { setText: write, getText: () => `${held}\n` };
  const host = options.plain
    ? { __quill: editor }
    : {
        __quill: editor,
        get value() {
          return held.replace(/\n*$/, "");
        },
        set value(text: string) {
          write(text);
        },
      };
  const composer = {
    waitFor: async () => undefined,
    click: async () => undefined,
    evaluate: async (run: (node: unknown, argument: unknown) => unknown, argument: unknown) => {
      if (options.hang) return new Promise(() => undefined);
      if (options.unreadable && argument === undefined) throw new Error("locator.evaluate: page error");
      return run({ closest: () => host }, argument);
    },
    // Key by key text lands in a list the editor already made, as it did before decision 026.
    pressSequentially: async (text: string) => {
      held += text;
    },
    press: async (key: string, limit?: { timeout?: number }) => {
      // Playwright waits 30 s for the element when no limit is given.
      const late = (options.enterAfterMs ?? 0) > (limit?.timeout ?? 30_000);
      if (options.enterFails || late) throw new Error("locator.press: Timeout 10000ms exceeded.\nCall log:");
      if (key === "Enter") sent.push(options.plain ? held : host.value!);
    },
  };
  const idle = { waitFor: async () => undefined, click: async () => undefined, count: async () => 0 };
  const picker = {
    ...idle,
    evaluateAll: async () => [{ modeId: "m1", label: "4 Hydrogen", disabled: false, selected: true }],
  };
  const locate = (selector: string): object => {
    if (selector.startsWith("rich-textarea")) return composer;
    if (selector === "uploader-file-preview") return { count: async () => previews };
    if (selector.startsWith("gem-menu-item[data-test-id^=")) return picker;
    return idle;
  };
  const page = {
    url: () => "https://gemini.google.com/app/a100000000000003",
    keyboard: {
      press: async (key: string) => {
        if (key === "Shift+Enter") held += "\n";
        if (key === "Enter") sent.push(held);
      },
    },
    locator: (selector: string) => {
      const found: object = locate(selector);
      return { ...found, first: () => found, filter: () => ({ first: () => found }) };
    },
    evaluate: async () => undefined,
    waitForTimeout: async () => new Promise((resolve) => setTimeout(resolve, 1)),
    on: (_event: string, listener: (response: unknown) => void) => void (onResponse = listener),
    off: () => undefined,
    waitForEvent: async () => ({
      setFiles: async (files: unknown[]) => {
        state.uploads += files.length;
        previews += options.previews ?? files.length;
        if (options.uploadNeverEnds) return;
        const status = options.uploadStatus ?? 200;
        for (const _ of files) {
          onResponse?.({ url: () => "https://x/ProcessFile", ok: () => status < 400, status: () => status });
        }
      },
    }),
    reload: async () => {
      state.reloads += 1;
      previews = 0;
    },
    waitForFunction: async (run: (argument: unknown) => unknown, argument: unknown) => {
      const response = { hasAttribute: () => false, querySelector: () => ({}) };
      const query = { textContent: options.draw?.(sent.at(-1) ?? "") ?? sent.at(-1) };
      const scope = globalThis as { document?: unknown };
      const before = scope.document;
      scope.document = { querySelectorAll: (selector: string) => [selector === "user-query" ? query : response] };
      try {
        if (options.silent || run(argument) !== true) throw new Error("page.waitForFunction: Timeout exceeded.");
      } finally {
        scope.document = before;
      }
    },
  };
  const browser = new GeminiBrowser({ geminiProfile: "/profile", dataRoot: "/data", browser: {} } as Config);
  Object.assign(browser, { page: page as unknown as Page });
  return { browser, sent, state, held: () => held, previews: () => previews };
}

const note: GeminiUpload = { name: "note.txt", buffer: Buffer.from("note") };

async function failure(run: Promise<unknown>): Promise<MiniEdithError> {
  const error = await run.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(MiniEdithError);
  return error as MiniEdithError;
}

const docsLink = "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg/edit";

const ordinaryPrompts: Record<string, string> = {
  "a plain line": "Reply with pong",
  "one line of 50,000 characters": "word ".repeat(10_000).trimEnd(),
  "3,000 short lines": Array.from({ length: 3_000 }, (_, index) => `line ${index}`).join("\n"),
  "a bullet list": "Compare:\n- one\n- two\n- three",
  "a numbered list": "Answer:\n1. first\n2. second\n3. third",
  "a list with stars": "* one\n* two",
  "a list nested by four spaces": "- one\n    - two",
  YAML: "key:\n  - a: 1\n    b: 2\n  - c: 3",
  "a code fence": "```ts\nconst a = 1;\n\n\treturn a;\n```",
  "blank lines and tabs": "\n\na\n\n\n\tb",
  "Docs and Drive links": `${docsLink} and https://drive.google.com/file/d/1AbCdEf/view`,
  "@ and / at a line start": "@Gmail find it\n/help\n@nobody",
  "accented letters, composed": "Réponds en français, señor".normalize("NFC"),
  emoji: "👩‍👩‍👧 ok 🇫🇷",
};

describe("Gemini prompt entry", () => {
  for (const plain of [false, true]) {
    test(`sends an ordinary prompt whole, ${plain ? "plain" : "rich"} editor`, async () => {
      for (const [name, prompt] of Object.entries(ordinaryPrompts)) {
        const { browser, sent } = fakeGemini({ plain });
        await browser.ask(prompt, { files: [] });
        expect({ name, sent: sent.map((text) => text.replace(/^\u200b/gm, "")) }).toEqual({ name, sent: [prompt] });
      }
    });
  }

  test("marks list-like lines as plain text only when the editor would change them", async () => {
    const list = fakeGemini();
    await list.browser.ask("- one\n- two", { files: [] });
    expect(list.sent).toEqual(["- one\n- two"]);
    const yaml = fakeGemini();
    await yaml.browser.ask("key:\n  - a: 1", { files: [] });
    expect(yaml.sent).toEqual(["key:\n\u200b  - a: 1"]);
  });

  test("allows the editor's own changes", async () => {
    for (const prompt of ["Réponds\nen français".normalize("NFD"), "one\r\ntwo\rthree\n\n", "\u200b- marked"]) {
      const { browser, sent } = fakeGemini();
      await browser.ask(prompt, { files: [] });
      expect(sent).toHaveLength(1);
    }
    expect(composerMismatch("a b", "a\u00a0b")).toBeDefined();
    expect(composerMismatch("a", "a ")).toBeDefined();
  });

  test("replaces a draft an earlier turn left behind", async () => {
    const { browser, sent } = fakeGemini({ draft: "half of an earlier pro" });
    await browser.ask("new prompt", { files: [] });
    expect(sent).toEqual(["new prompt"]);
  });

  test("sends nothing and clears the composer when text is missing", async () => {
    const { browser, sent, held } = fakeGemini({ afterWrite: (text) => text.slice(0, -4) });
    const error = await failure(browser.ask("first line\nsecond secret", { files: [] }));
    expect(error.code).toBe("UPSTREAM_ERROR");
    expect(error.message).toBe(
      "Gemini's composer did not take the prompt as given: it held 20 characters where the prompt has 24, and they " +
        "first differ on line 2. Nothing was sent, and the composer was cleared. " +
        "Rerun the prompt; if it keeps happening, the Gemini page has changed.",
    );
    expect(sent).toEqual([]);
    expect(held()).toBe("");
  });

  test("sends nothing when the page adds text to the prompt", async () => {
    const { browser, sent } = fakeGemini({ afterWrite: (text) => `earlier draft\n${text}` });
    await failure(browser.ask("new prompt", { files: [] }));
    expect(sent).toEqual([]);
  });

  test("sends nothing when the composer cannot be read back", async () => {
    const { browser, sent } = fakeGemini({ unreadable: true });
    const error = await failure(browser.ask("new prompt", { files: [] }));
    expect(error.message).toContain("its text could not be read back. Nothing was sent, and the composer was cleared.");
    expect(sent).toEqual([]);
  });

  test("says so when the composer keeps its text after clearing", async () => {
    const { browser } = fakeGemini({ keepsText: true, afterWrite: (text) => text.slice(1) });
    const error = await failure(browser.ask("new prompt", { files: [] }));
    expect(error.message).toContain("Nothing was sent, but the composer could not be cleared.");
  });

  test("gives up on an Enter the page does not take within ten seconds or the turn's time", async () => {
    for (const [enterAfterMs, timeoutMs] of [
      [20_000, 300_000],
      [5_000, 1_000],
    ] as const) {
      const { browser, sent } = fakeGemini({ enterAfterMs });
      await failure(browser.ask("hello", { files: [], timeoutMs }));
      expect(sent).toEqual([]);
    }
  });

  test("notices the composer's length limit", async () => {
    const { browser, sent, held } = fakeGemini({ limit: 32_000 });
    const error = await failure(browser.ask("x".repeat(32_001), { files: [] }));
    expect(error.message).toContain("it held 32000 characters where the prompt has 32001");
    expect(error.message).toContain("Nothing was sent, and the composer was cleared. Gemini cuts a prompt over");
    expect(error.message).toContain("attach the text with --file.");
    expect(sent).toEqual([]);
    expect(held()).toBe("");

    // As long, but changed rather than cut.
    const changed = fakeGemini({ afterWrite: (text) => `y${text.slice(1, -1)}` });
    const other = await failure(changed.browser.ask("x".repeat(40_000), { files: [] }));
    expect(other.message).not.toContain("Gemini cuts a prompt");

    // As long and whole, but refused for a left-over file.
    const file = fakeGemini({ leftPreviews: 1 });
    const extra = await failure(file.browser.ask("x".repeat(40_000), { files: [] }));
    expect(extra.message).not.toContain("Gemini cuts a prompt");
  });

  test("sends nothing once the timeout has passed, even when the page hangs", async () => {
    const late = fakeGemini();
    const passed = await failure(late.browser.ask("late", { files: [], timeoutMs: 0 }));
    expect(passed.message).toBe(
      "The turn's timeout passed before the prompt could be sent. Nothing was sent, and the composer was cleared. " +
        "Rerun with a longer --timeout.",
    );
    expect(late.sent).toEqual([]);
    expect(late.held()).toBe("");

    const hung = fakeGemini({ hang: true });
    Object.assign(hung.browser, { clearComposer: async () => false });
    const error = await failure(hung.browser.ask("never lands", { files: [], timeoutMs: 20 }));
    expect(error.message).toContain("Nothing was sent, but the composer could not be cleared.");
    expect(hung.sent).toEqual([]);
  });

  test("sends a prompt with its files, and nothing when one is missing or left over", async () => {
    const whole = fakeGemini();
    await whole.browser.ask("read it", { files: [note] });
    expect(whole.sent).toEqual(["read it"]);

    // The preview goes away between the upload and the send.
    const lost = fakeGemini();
    const clearing = lost.browser as unknown as { composerText: (...args: unknown[]) => Promise<string | undefined> };
    const read = clearing.composerText.bind(lost.browser);
    clearing.composerText = async (page, limit, text) => {
      if (text === "read it") await (page as Page).reload();
      return read(page, limit, text);
    };
    const missing = await failure(lost.browser.ask("read it", { files: [note] }));
    expect(missing.message).toContain("it held 0 files where the prompt has 1. Nothing was sent");
    expect(lost.sent).toEqual([]);

    const extra = fakeGemini({ leftPreviews: 1 });
    const error = await failure(extra.browser.ask("no file", { files: [] }));
    expect(error.message).toContain("it held 1 files where the prompt has 0. Nothing was sent, and the composer was");
    expect(extra.sent).toEqual([]);
    expect(extra.previews()).toBe(0);

    const both = fakeGemini({ leftPreviews: 1 });
    await failure(both.browser.ask("read it", { files: [note] }));
    expect(both.state.uploads).toBe(0);
    expect(both.previews()).toBe(0);
  });

  test("clears the files of an upload that fails or outlasts the timeout", async () => {
    const refused = fakeGemini({ uploadStatus: 400 });
    const error = await failure(refused.browser.ask("read it", { files: [note] }));
    expect(error.message).toBe(
      "Gemini refused an attached file (HTTP 400). Nothing was sent, and the composer was cleared. Rerun the prompt.",
    );
    expect(refused.previews()).toBe(0);

    const slow = fakeGemini({ uploadNeverEnds: true });
    const late = await failure(slow.browser.ask("read it", { files: [note], timeoutMs: 30 }));
    expect(late.message).toContain("did not finish processing the attached files within 0s. Nothing was sent");
    expect(slow.sent).toEqual([]);
    expect(slow.previews()).toBe(0);
  });

  test("never invites a rerun once the prompt may have been sent", async () => {
    const unsure = "The prompt may have been sent";
    const enter = await failure(fakeGemini({ enterFails: true }).browser.ask("hello", { files: [] }));
    expect(enter.message).toBe(
      `locator.press: Timeout 10000ms exceeded. ${unsure}, and the composer was cleared. ` +
        "Check Gemini before rerunning it.",
    );
    const answer = await failure(fakeGemini({ silent: true }).browser.ask("hello", { files: [], timeoutMs: 2_000 }));
    expect(answer.message).toBe(
      `Gemini did not finish answering within 2s. ${unsure}; check Gemini before rerunning it.`,
    );
  });

  test("recognizes a sent list drawn with or without its numbers", async () => {
    const drawList = (prompt: string): string => prompt.replace(/^\d+\. /gm, "").replaceAll("\n", "");
    const drawText = (prompt: string): string => prompt;
    const prompts = ["1. first\n2. second", "Top 3:\n1. 12\n2. 13", "1. 12\n2. 13", "3. third\n4. fourth", "42"];
    for (const prompt of [...prompts, "5. 12\n6. 13"]) {
      for (const draw of [drawList, drawText]) {
        const { browser } = fakeGemini({ draw });
        expect(await browser.ask(prompt, { files: [] })).toMatchObject({ conversation });
      }
    }
    const other = fakeGemini({ draw: () => "Transcribe part 1" });
    await failure(other.browser.ask("Transcribe part 2", { files: [] }));
  });

  test("recognizes a sent prompt whose letters the editor composed", async () => {
    for (const form of ["NFC", "NFD"]) {
      const { browser } = fakeGemini({ draw: (prompt) => prompt.normalize(form) });
      expect(await browser.ask("Réponds".normalize("NFD"), { files: [] })).toMatchObject({ conversation });
    }
  });
});
