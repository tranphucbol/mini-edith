import { mkdir } from "node:fs/promises";
import { chromium, type BrowserContext, type Page } from "playwright";
import type { Config } from "@/core/config.ts";
import { measureAction, type Logger } from "@/core/debug.ts";
import { MiniEdithError, type MiniEdithErrorCode } from "@/core/errors.ts";
import {
  perplexityImportTarget,
  replaceImportedCookies,
  sessionCookieNames,
  type ImportedCookie,
} from "@/core/session/chromium-profile.ts";
import type { DirectoryLock, LockHandle } from "@/core/session/lock.ts";
import type { AssistantUpload } from "@/services/assistant/frames.ts";
import { passCheckInPlainBrowser, type ClearanceOptions, type ClearanceOutcome } from "./chatgpt-clearance.ts";
import { isCloudflareChallenge, splitPromptLines, textDifference } from "./chatgpt.ts";
import { createHeldProfileLock, placeOutOfView } from "./held-window.ts";

/**
 * Owns the one Chromium profile, headless by default, that is signed in to Perplexity, and nothing else.
 *
 * It drives the web app as Gemini's does (decision 019): the page builds and sends its own request, and mini-edith
 * reads the saved conversation back to learn what was asked and answered. No error from Playwright is passed
 * on, because its message can quote a request with its headers. See docs/decisions/027_perplexity_prompting.md.
 */

const appUrl = perplexityImportTarget.session.origin;
const signInUrl = `${appUrl}/auth/signin?callbackUrl=${encodeURIComponent(`${appUrl}/`)}`;
const sessionCookie = { name: perplexityImportTarget.session.prefix, domain: "perplexity.ai" } as const;
/** An emailed code or a second factor takes a human a while, so the plain window waits this long. */
const defaultSignInTimeoutMs = 600_000;
const defaultTurnTimeoutMs = 300_000;
const menuTimeoutMs = 10_000;
const sendTimeoutMs = 10_000;
const askPath = "/rest/sse/perplexity_ask";

/** How long each step may take; a test passes shorter ones. */
const defaultLimits = {
  composerMs: 30_000,
  sessionMs: 10_000,
  entryMs: 10_000,
  uploadMs: 120_000,
  readMs: 25_000,
  conversationMs: 15_000,
  closeMs: 10_000,
};
export type PerplexityLimits = typeof defaultLimits;

const elsewhereMessage = "The page is no longer on Perplexity.";
const noBrowserMessage = "The Perplexity browser is not running. Start it with: mini-edith perplexity serve";

export const perplexityChallengeMessage =
  "Perplexity is behind a bot check that the held browser did not pass. Pass it yourself in an ordinary window: " +
  "mini-edith perplexity stop && mini-edith perplexity auth --refresh";

const selectors = {
  composer: 'div[role="textbox"][data-lexical-editor="true"]',
  submit: 'button[aria-label="Submit"]',
  modelButton: 'button[aria-label="Model"]',
  modelEntry: '[role="menuitem"], [role="menuitemradio"]',
  fileInput: 'input[type="file"]',
  declineCookies: 'button:has-text("Decline optional")',
} as const;

/** Everything mini-edith reads from Perplexity's own endpoints; nothing else can be asked for. */
export type PerplexityRead =
  | { kind: "models" | "usage" | "account" }
  | { kind: "conversations"; limit: number; offset: number }
  | { kind: "conversation"; id: string; cursor?: string };

/** The one request a read makes, relative to Perplexity's origin. */
export function readRequest(read: PerplexityRead): { path: string; body?: string } {
  switch (read.kind) {
    case "models":
      return { path: "/rest/models/config/v2" };
    case "usage":
      return { path: "/rest/rate-limit/status" };
    case "account":
      return { path: "/api/auth/session" };
    case "conversations":
      return {
        path: "/rest/thread/list_ask_threads",
        body: JSON.stringify({
          limit: read.limit,
          offset: read.offset,
          ascending: false,
          search_term: "",
          exclude_asi: true,
        }),
      };
    case "conversation":
      if (!conversationPattern.test(read.id)) throw new Error("Invalid Perplexity conversation id");
      return { path: `/rest/thread/${read.id}?${conversationQuery(read.cursor)}` };
  }
}

/** What the web app asks for, oldest turn first, so that a reply carries whole answers and says if it goes on. */
function conversationQuery(cursor: string | undefined): string {
  return new URLSearchParams({
    with_schematized_response: "true",
    version: "2.18",
    source: "default",
    limit: "100",
    offset: "0",
    from_first: "true",
    supported_block_use_cases: "answer_modes",
    ...(cursor === undefined ? {} : { cursor }),
  }).toString();
}

const conversationPattern = /^[A-Za-z0-9][\w.~-]{7,255}$/;

/** The id in a conversation's address; a turn on its way shows `/search/new/<id>` first, which is not one yet. */
export function conversationFromUrl(url: string): string | undefined {
  try {
    const { origin, pathname } = new URL(url);
    const id = /^\/(?:session|search)\/([^/]+)$/.exec(pathname)?.[1];
    return origin === appUrl && id !== undefined && conversationPattern.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Whether Perplexity's session read names an account, or `undefined` without an answer. Runs in the page. */
export async function readAccount(request: { origin: string; timeoutMs: number }): Promise<boolean | undefined> {
  if (location.origin !== request.origin) return undefined;
  const response = await fetch("/api/auth/session", {
    redirect: "error",
    signal: AbortSignal.timeout(request.timeoutMs),
  });
  if (!response.ok) return undefined;
  const session = (await response.json()) as { user?: unknown } | null;
  return typeof session?.user === "object" && session.user !== null;
}

/** Makes one read from inside the page. A path alone would follow the page to wherever it is by now. */
export async function readPath(request: {
  origin: string;
  path: string;
  body?: string;
  timeoutMs: number;
}): Promise<{ status: number; body: string }> {
  if (location.origin !== request.origin) return { status: 0, body: "" };
  const response = await fetch(request.path, {
    redirect: "error",
    signal: AbortSignal.timeout(request.timeoutMs),
    ...(request.body === undefined
      ? {}
      : { method: "POST", headers: { "content-type": "application/json" }, body: request.body }),
  });
  return { status: response.status, body: response.ok ? await response.text() : "" };
}

/** The files the composer holds and whether one still uploads. Runs in the page. */
export function composerFiles(composer: HTMLElement): { names: string[]; busy: boolean } {
  const holder = composer.closest("[data-composer]");
  if (!holder) throw new Error("no composer");
  const buttons = Array.from(holder.querySelectorAll('button[aria-label^="Remove "]'));
  return {
    names: buttons.map((button) => (button.getAttribute("aria-label") ?? "").slice("Remove ".length)),
    busy: holder.querySelector('[aria-busy="true"]') !== null,
  };
}

/**
 * The names of the composer's pressed mode buttons. Runs in the page.
 *
 * The first button stands for Search and for Deep Research, Study, Model Council, and Control Browser alike,
 * and is named after the one that is chosen; the second is Computer.
 */
export function composerModes(composer: HTMLElement): string[] {
  const pressed = composer
    .closest("[data-composer]")
    ?.querySelectorAll('[data-command-menu-control] button[aria-pressed="true"]');
  return Array.from(pressed ?? []).map((button) => button.getAttribute("aria-label") ?? "");
}

/** Takes every file out of the composer. Runs in the page. */
export function removeComposerFiles(composer: HTMLElement): void {
  const holder = composer.closest("[data-composer]");
  holder?.querySelectorAll<HTMLButtonElement>('button[aria-label^="Remove "]').forEach((button) => button.click());
}

/** Pastes `text` into the composer as plain text, on `origin` only. Runs in the page. */
export function pasteText(composer: HTMLElement, { text, origin }: { text: string; origin: string }): void {
  if (location.origin !== origin) throw new Error("another origin");
  composer.focus();
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  composer.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
}

/**
 * The text the composer holds, read from the editor's own state: the state is what the page sends, while its
 * drawing can differ. A node that is not text, such as a mention, reads as U+FFFC. Runs in the page.
 */
export function composerContent(composer: HTMLElement): string {
  interface EditorNode {
    type?: string;
    text?: string;
    children?: EditorNode[];
  }
  const editor = (composer as { __lexicalEditor?: { getEditorState(): { toJSON(): { root: EditorNode } } } })
    .__lexicalEditor;
  if (!editor) throw new Error("no editor");
  const textOf = (node: EditorNode): string => {
    if (node.type === "linebreak") return "\n";
    if (node.type === "text" || node.type === "tab") return node.text ?? "";
    return node.type === "paragraph" ? (node.children ?? []).map(textOf).join("") : "\ufffc";
  };
  return (editor.getEditorState().toJSON().root.children ?? []).map(textOf).join("\n");
}

/** Describes how the composer's text differs from the prompt; exact apart from the form of a line break. */
export function composerMismatch(prompt: string, shown: string): string | undefined {
  return textDifference(splitPromptLines(prompt).join("\n"), shown);
}

/** Adds to an error raised after the click that the prompt is, or may be, on its way, and a rerun sends it again. */
export function sentAlready(error: unknown, certainty: "may have been" | "was", advice: string): MiniEdithError {
  return withNote(error, `The prompt ${certainty} sent; ${advice}`);
}

/** Adds `note` to a failure of mini-edith's own; anything else came from Playwright and is not repeated. */
export function withNote(error: unknown, note: string): MiniEdithError {
  const reason = error instanceof MiniEdithError ? error.message : "The Perplexity page did not respond as expected.";
  return new MiniEdithError(
    error instanceof MiniEdithError ? error.code : "UPSTREAM_ERROR",
    `${reason.replace(/([^.!?])$/, "$1.")} ${note}`,
    { area },
  );
}

const area = "perplexity";

export type PerplexityContextLauncher = (
  userDataDir: string,
  options: { headless: boolean } & Config["browser"],
) => Promise<BrowserContext>;

const launchPerplexityContext: PerplexityContextLauncher = (userDataDir, options) =>
  chromium.launchPersistentContext(userDataDir, options);

function createPerplexityLock(profile: string): DirectoryLock {
  return createHeldProfileLock(
    profile,
    (holder) =>
      `The Perplexity browser profile is already in use${holder}. ` +
      "If a session holds it, stop it with: mini-edith perplexity stop",
  );
}

export type PerplexityAuthOutcome = "already-signed-in" | "signed-in";

export class PerplexityBrowser {
  private context: BrowserContext | undefined;
  private page: Page | undefined;
  private held: LockHandle | undefined;
  private deliberateClose = false;
  private hidden = true;
  private windowLost: (() => void) | undefined;
  private readonly limits: PerplexityLimits;

  constructor(
    private readonly config: Config,
    private readonly logger?: Logger,
    private readonly launch: PerplexityContextLauncher = launchPerplexityContext,
    private readonly lock: DirectoryLock = createPerplexityLock(config.perplexityProfile),
    private readonly plainWindow: (options: ClearanceOptions) => Promise<ClearanceOutcome> = passCheckInPlainBrowser,
    limits: Partial<PerplexityLimits> = {},
  ) {
    this.limits = { ...defaultLimits, ...limits };
  }

  /**
   * Signs the profile in through an ordinary, unautomated window, as `mini-edith gemini auth` does.
   *
   * The window ends when the session cookie reaches disk or the user quits it. Either way Perplexity itself
   * is asked afterwards whether it knows the account, so the answer does not rest on a cookie's name.
   */
  async authenticate(
    options: { refresh?: boolean; timeoutMs?: number; onWindow?: () => void } = {},
  ): Promise<PerplexityAuthOutcome> {
    if (!options.refresh && (await this.accountKnown())) return "already-signed-in";
    const held = await this.acquire();
    options.onWindow?.();
    let outcome: ClearanceOutcome;
    try {
      outcome = await measureAction("perplexity.auth", this.logger, () =>
        this.plainWindow({
          profile: this.config.perplexityProfile,
          launch: this.config.browser,
          logger: this.logger,
          timeoutMs: options.timeoutMs ?? defaultSignInTimeoutMs,
          target: { url: signInUrl, cookie: sessionCookie, area: "perplexity" },
        }),
      );
    } finally {
      await held.release();
    }
    if (await this.accountKnown()) return "signed-in";
    throw new MiniEdithError(
      "PERPLEXITY_SIGNED_OUT",
      outcome === "timed-out"
        ? "Perplexity sign-in did not finish in time. Run mini-edith perplexity auth again."
        : "The window closed, but Perplexity does not report a signed-in account. Run mini-edith perplexity auth again.",
      { area: "perplexity" },
    );
  }

  /**
   * Replaces this profile's Perplexity cookies with a session read from another browser, without opening a
   * page. Names, never values, come back.
   */
  async importSession(cookies: readonly ImportedCookie[]): Promise<{ sessionCookies: readonly string[] }> {
    if (sessionCookieNames(perplexityImportTarget, cookies).length === 0) {
      throw failure(
        "PERPLEXITY_SIGNED_OUT",
        "That browser profile carries no Perplexity session. Sign in to Perplexity there first, then rerun this command.",
      );
    }
    await this.launchProfile(true);
    try {
      const context = this.requireContext();
      await measureAction("perplexity.import", this.logger, () =>
        replaceImportedCookies(context, perplexityImportTarget, cookies),
      );
      return { sessionCookies: sessionCookieNames(perplexityImportTarget, await context.cookies(appUrl)) };
    } catch (error) {
      if (error instanceof MiniEdithError) throw error;
      // Playwright's message may quote a cookie, so neither it nor its cause is passed on.
      throw failure("UPSTREAM_ERROR", "The Perplexity profile's cookies could not be read.");
    } finally {
      await this.close();
    }
  }

  /**
   * Launches the profile headless and opens Perplexity. Does not require a signed-in session.
   *
   * A bot check there is met once more with a headed window out of view, which stays for this browser's life. No
   * other failure changes the mode, and a check in the headed window is reported as before (decision 027).
   */
  async start(): Promise<void> {
    if (this.context) return;
    await this.openApp(true);
    if (!(await this.challenged())) return;
    this.logger?.log({ level: "warn", message: "perplexity.headless met a bot check; reopening headed" });
    await this.close();
    await this.openApp(false);
  }

  /** Whether the held browser runs without a window. */
  headless(): boolean {
    return this.hidden;
  }

  private async openApp(headless: boolean): Promise<void> {
    await this.launchProfile(headless);
    try {
      if (!headless) await this.moveOutOfView();
      await this.goto(appUrl);
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    const { context, held } = this;
    this.deliberateClose = true;
    this.context = undefined;
    this.page = undefined;
    this.held = undefined;
    try {
      // After a signal during a launch Playwright has closed the browser itself, and this close never answers.
      await measureAction("perplexity.close", this.logger, () =>
        within(context?.close() ?? Promise.resolve(), this.limits.closeMs),
      ).catch(() => undefined);
    } finally {
      await held?.release();
    }
  }

  onWindowLost(listener: () => void): void {
    this.windowLost = listener;
  }

  async started(): Promise<boolean> {
    return this.context !== undefined;
  }

  async challenged(): Promise<boolean> {
    const page = this.page;
    if (!page || page.isClosed()) return false;
    return isCloudflareChallenge(page.url(), await within(page.title(), this.limits.sessionMs).catch(() => ""));
  }

  async signedIn(): Promise<boolean> {
    return (await this.account()) === true;
  }

  /** Whether Perplexity names an account; signed out it answers an empty object. `undefined` without an answer. */
  private async account(): Promise<boolean | undefined> {
    const page = this.requirePage();
    const timeoutMs = this.limits.sessionMs;
    return within(page.evaluate(readAccount, { origin: appUrl, timeoutMs }), timeoutMs).catch(() => undefined);
  }

  /** Positions the page on a fresh conversation, or on `conversation`, and checks it landed there. */
  async open(conversation?: string): Promise<void> {
    await this.goto(conversation === undefined ? appUrl : `${appUrl}/session/${conversation}`);
    await this.composerReady();
    if (conversationFromUrl(this.requirePage().url()) === conversation) return;
    if (conversation === undefined) {
      throw failure("UPSTREAM_ERROR", "Perplexity opened an earlier conversation instead of a new one.");
    }
    throw failure(
      "NOT_FOUND",
      `Perplexity did not land on conversation ${conversation}; it is likely deleted or unreachable. ` +
        "Rerun without --continue to start a new conversation.",
    );
  }

  /**
   * Sends one prompt from the open page and waits until its answer has streamed, and returns the conversation.
   *
   * Nothing is sent once `timeoutMs` has passed; the answer then has `timeoutMs` of its own.
   */
  async ask(
    prompt: string,
    options: { model?: string; files: readonly AssistantUpload[]; timeoutMs?: number },
  ): Promise<{ conversation: string; elapsedMs: number }> {
    const page = this.requirePage();
    const started = Date.now();
    const timeoutMs = options.timeoutMs ?? defaultTurnTimeoutMs;
    const names = options.files.map((file) => file.name);
    try {
      await this.composerReady();
      await this.requireFiles([], 0);
      if (options.model !== undefined) await this.selectModel(options.model);
      await this.requireSearchMode(this.limits.entryMs);
      if (options.files.length > 0) await this.attach(options.files);
      await this.enterPrompt(prompt);
      await this.requireFiles(names, 0);
      await this.requireSearchMode(0);
      if (!isOnPerplexity(page.url())) throw failure("UPSTREAM_ERROR", elsewhereMessage);
      if (Date.now() >= started + timeoutMs) {
        throw failure("UPSTREAM_ERROR", "The turn's timeout passed before the prompt could be sent.");
      }
    } catch (error) {
      throw await this.refusal(error);
    }
    try {
      const answered = this.answerStream(page, timeoutMs);
      // A failed click leaves this wait behind, and its later rejection must not end the daemon.
      answered.catch(() => undefined);
      // One click, never repeated: whether a failed click reached the page cannot be told.
      await page
        .locator(selectors.submit)
        .first()
        .click({ timeout: sendTimeoutMs })
        .catch(() => {
          throw failure("UPSTREAM_ERROR", "The Submit button could not be clicked.");
        });
      await measureAction("perplexity.answer", this.logger, () => answered);
      return { conversation: await this.currentConversation(page), elapsedMs: Date.now() - started };
    } catch (error) {
      throw sentAlready(error, "may have been", "check Perplexity before rerunning it.");
    }
  }

  /** Runs one of the fixed reads from inside the page, whose session never leaves the browser. */
  async read(read: PerplexityRead): Promise<unknown> {
    const { path, body } = readRequest(read);
    const page = this.requirePage();
    if (!isOnPerplexity(page.url())) await this.goto(appUrl);
    const timeoutMs = this.limits.readMs;
    const result = await measureAction("perplexity.read", this.logger, () =>
      within(page.evaluate(readPath, { path, body, origin: appUrl, timeoutMs }), timeoutMs).catch(() => ({
        status: 0,
        body: "",
      })),
    );
    if (result.status === 200) {
      try {
        return JSON.parse(result.body) as unknown;
      } catch {
        throw failure("UPSTREAM_ERROR", `Perplexity's ${read.kind} read was not JSON.`);
      }
    }
    if (await this.challenged()) throw failure("UPSTREAM_ERROR", perplexityChallengeMessage);
    if (result.status === 401 || result.status === 403) {
      if ((await this.account()) === false) throw signedOut();
    }
    throw failure(
      result.status === 404 ? "NOT_FOUND" : "UPSTREAM_ERROR",
      result.status === 0
        ? `Perplexity's ${read.kind} read got no answer.`
        : `Perplexity's ${read.kind} read answered HTTP ${result.status}.`,
    );
  }

  private async goto(url: string): Promise<void> {
    const page = this.requirePage();
    try {
      await measureAction("perplexity.goto", this.logger, () => page.goto(url, { waitUntil: "domcontentloaded" }));
    } catch {
      throw failure(
        "UPSTREAM_ERROR",
        "Perplexity could not be opened. Check the network connection, then rerun this command.",
      );
    }
  }

  private async composerReady(): Promise<void> {
    const page = this.requirePage();
    const shown = await page
      .locator(selectors.composer)
      .first()
      .waitFor({ state: "visible", timeout: this.limits.composerMs })
      .then(
        () => true,
        () => false,
      );
    if (await this.challenged()) throw failure("UPSTREAM_ERROR", perplexityChallengeMessage);
    // Perplexity answers a few questions signed out, in a conversation no account keeps.
    const account = await this.account();
    if (account === false) throw signedOut();
    if (account === undefined) {
      throw failure("UPSTREAM_ERROR", "Perplexity did not say whether an account is signed in.");
    }
    if (!shown) throw failure("UPSTREAM_ERROR", "The Perplexity composer did not appear. The page may have changed.");
    const decline = page.locator(selectors.declineCookies).first();
    if (await decline.isVisible().catch(() => false))
      await decline.click({ timeout: menuTimeoutMs }).catch(() => undefined);
  }

  /** Chooses `label` in the model menu and checks that the button names it. */
  private async selectModel(label: string): Promise<void> {
    const page = this.requirePage();
    const button = page.locator(selectors.modelButton).first();
    const entries = page.locator(selectors.modelEntry);
    const chosen = await measureAction("perplexity.model", this.logger, async () => {
      await button.click({ timeout: menuTimeoutMs });
      await entries.first().waitFor({ state: "visible", timeout: menuTimeoutMs });
      // The whole first line, because one model's name can begin another's.
      const index = (await entries.allInnerTexts()).findIndex((text) => firstLine(text) === label);
      if (index < 0) return undefined;
      await entries.nth(index).click({ timeout: menuTimeoutMs });
      await entries.first().waitFor({ state: "hidden", timeout: menuTimeoutMs });
      return firstLine(await button.innerText({ timeout: menuTimeoutMs }));
    }).catch(() => undefined);
    // What the button shows for Best is not known; the recorded turn tells which model answered.
    if (chosen !== undefined && (chosen === label || label === "Best")) return;
    await page.keyboard.press("Escape").catch(() => undefined);
    throw failure("PERPLEXITY_MODEL_UNAVAILABLE", `Perplexity's model menu did not take ${label}.`);
  }

  /** Throws unless Search is the composer's one chosen mode within `waitMs`: another mode can spend credits. */
  private async requireSearchMode(waitMs: number): Promise<void> {
    const page = this.requirePage();
    const deadline = Date.now() + waitMs;
    for (;;) {
      const modes = await page
        .locator(selectors.composer)
        .first()
        .evaluate(composerModes, undefined, { timeout: this.limits.entryMs })
        .catch((): string[] => []);
      if (modes.length === 1 && modes[0] === "Search") return;
      if (Date.now() >= deadline) {
        throw failure(
          "UPSTREAM_ERROR",
          modes.some(Boolean)
            ? `Perplexity's composer is in ${modes.join(" and ")} mode, and mini-edith prompts in Search only.`
            : "The mode of Perplexity's composer could not be read, and mini-edith prompts in Search only.",
        );
      }
      await page.waitForTimeout(100);
    }
  }

  /** Attaches files through the page's own input and waits until the composer holds each of them, uploaded. */
  private async attach(files: readonly AssistantUpload[]): Promise<void> {
    await measureAction("perplexity.attach", this.logger, async () => {
      await this.requirePage()
        .locator(selectors.fileInput)
        .first()
        .setInputFiles(
          files.map((file) => ({
            name: file.name,
            mimeType: file.mimeType ?? "application/octet-stream",
            buffer: file.buffer,
          })),
          { timeout: menuTimeoutMs },
        )
        .catch(() => {
          throw failure("UPSTREAM_ERROR", "Perplexity did not take the attached files.");
        });
      await this.requireFiles(
        files.map((file) => file.name),
        this.limits.uploadMs,
      );
    });
  }

  /** Throws unless the composer comes to hold exactly these files, all uploaded, within `waitMs`. */
  private async requireFiles(expected: readonly string[], waitMs: number): Promise<void> {
    const page = this.requirePage();
    const deadline = Date.now() + waitMs;
    for (;;) {
      const held = await page
        .locator(selectors.composer)
        .first()
        .evaluate(composerFiles, undefined, { timeout: this.limits.entryMs })
        .catch(() => undefined);
      const problem = fileProblem(held, expected);
      if (problem === undefined) return;
      if (Date.now() >= deadline) throw failure("UPSTREAM_ERROR", problem);
      await page.waitForTimeout(100);
    }
  }

  /** Puts the whole prompt into the emptied composer and compares it right before the caller's click. */
  private async enterPrompt(prompt: string): Promise<void> {
    if (!(await this.clearComposer()))
      throw failure("UPSTREAM_ERROR", "Perplexity's composer still holds earlier text.");
    const composer = this.requirePage().locator(selectors.composer).first();
    await composer.evaluate(pasteText, { text: prompt, origin: appUrl }, { timeout: this.limits.entryMs }).catch(() => {
      throw failure("UPSTREAM_ERROR", "The prompt could not be entered into Perplexity's composer.");
    });
    await this.requireComposerText(prompt);
    await this.submitOffered();
    await this.requireComposerText(prompt);
  }

  /**
   * Waits for the Submit button, which appears with the text and stays disabled while a file uploads.
   *
   * A trial click only waits, and a short one at a time, so that a page that went elsewhere is noticed at once.
   */
  private async submitOffered(): Promise<void> {
    const page = this.requirePage();
    const address = page.url();
    const deadline = Date.now() + this.limits.uploadMs;
    for (;;) {
      if (page.url() !== address) throw failure("UPSTREAM_ERROR", "The page moved on after the prompt was entered.");
      const offered = await page
        .locator(selectors.submit)
        .first()
        .click({ trial: true, timeout: Math.min(1_000, this.limits.uploadMs) })
        .then(
          () => true,
          () => false,
        );
      if (offered) return;
      if (Date.now() >= deadline) throw failure("UPSTREAM_ERROR", "Perplexity did not offer its Submit button.");
      await page.waitForTimeout(100);
    }
  }

  private async requireComposerText(prompt: string): Promise<void> {
    const shown = await this.settledText((text) => composerMismatch(prompt, text) === undefined);
    const difference = shown === undefined ? "its text could not be read back" : composerMismatch(prompt, shown);
    if (difference !== undefined) {
      throw failure("UPSTREAM_ERROR", `Perplexity's composer did not take the prompt as given: ${difference}.`);
    }
  }

  /** Reads the composer until `ready` accepts it or the time for that is up, and returns the last reading. */
  private async settledText(ready: (text: string) => boolean): Promise<string | undefined> {
    const page = this.requirePage();
    const deadline = Date.now() + this.limits.entryMs;
    for (;;) {
      const text = await page
        .locator(selectors.composer)
        .first()
        .evaluate(composerContent, undefined, { timeout: this.limits.entryMs })
        .catch(() => undefined);
      if ((text !== undefined && ready(text)) || Date.now() >= deadline) return text;
      await page.waitForTimeout(100);
    }
  }

  /** Empties the composer's text, and with it the draft the page keeps for its tab. */
  private async clearComposer(): Promise<boolean> {
    const page = this.requirePage();
    const composer = page.locator(selectors.composer).first();
    try {
      await composer.focus({ timeout: this.limits.entryMs });
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.press("Backspace");
      return (await this.settledText((text) => text === "")) === "";
    } catch {
      return false;
    }
  }

  /** Takes the files out of the composer, and reports whether none is left. */
  private async clearFiles(): Promise<boolean> {
    try {
      await this.requirePage()
        .locator(selectors.composer)
        .first()
        .evaluate(removeComposerFiles, undefined, { timeout: this.limits.entryMs });
      await this.requireFiles([], this.limits.entryMs);
      return true;
    } catch {
      return false;
    }
  }

  /** The error for a prompt that was not submitted, once the composer is empty again. */
  private async refusal(reason: unknown): Promise<MiniEdithError> {
    this.logger?.log({ level: "error", message: "perplexity.send withheld" });
    // Another site's page is left as it is.
    const cleared = isOnPerplexity(this.page?.url() ?? "") && (await this.clearComposer()) && (await this.clearFiles());
    return withNote(reason, `Nothing was sent${cleared ? "." : ", but the composer could not be cleared."}`);
  }

  /**
   * Resolves once the page's own request for the answer has ended, or fails on Perplexity's refusal.
   *
   * The page cancels the stream itself when the answer is whole, which Playwright reports as a failed request and
   * never as a finished response. A dropped stream looks the same, so the read-back waits for the record.
   *
   * A page that loads another document, closes, or crashes ends the wait. Perplexity's own change of address after
   * the send loads no document.
   */
  private async answerStream(page: Page, timeoutMs: number): Promise<void> {
    const late = failure(
      "UPSTREAM_ERROR",
      `Perplexity did not finish answering within ${Math.round(timeoutMs / 1000)}s.`,
    );
    let end = (): void => undefined;
    const ended = new Promise<void>((resolve) => (end = resolve));
    let lose = (_message: string): void => undefined;
    const lost = new Promise<never>((_resolve, reject) => {
      lose = (message) => reject(failure("UPSTREAM_ERROR", message));
    });
    lost.catch(() => undefined);
    let responded = false;
    const onEnd = (request: { url(): string }) => {
      if (!isAsk(request.url())) return;
      if (responded) end();
      else lose("The request to Perplexity ended without an answer.");
    };
    const onGone = () => lose("The page was reloaded or closed before Perplexity had answered.");
    const isAnswer = (candidate: { url(): string }) => {
      const answers = isAsk(candidate.url());
      responded ||= answers;
      return answers;
    };
    page.on("requestfailed", onEnd);
    page.on("requestfinished", onEnd);
    page.on("domcontentloaded", onGone);
    page.on("close", onGone);
    page.on("crash", onGone);
    try {
      const answer = page.waitForResponse(isAnswer, { timeout: timeoutMs }).catch(() => {
        throw late;
      });
      const response = await Promise.race([answer, lost]);
      if (response.status() === 429)
        throw failure("PERPLEXITY_LIMIT_REACHED", "Perplexity refused the prompt (HTTP 429).");
      // Cloudflare's own mark on a request it answered with a check.
      if (response.headers()["cf-mitigated"] === "challenge") {
        throw failure("UPSTREAM_ERROR", perplexityChallengeMessage);
      }
      if (!response.ok()) throw failure("UPSTREAM_ERROR", `Perplexity refused the prompt (HTTP ${response.status()}).`);
      const timer = within(ended, timeoutMs).catch(() => {
        throw late;
      });
      await Promise.race([timer, lost]);
    } finally {
      page.off("requestfailed", onEnd);
      page.off("requestfinished", onEnd);
      page.off("domcontentloaded", onGone);
      page.off("close", onGone);
      page.off("crash", onGone);
    }
  }

  private async currentConversation(page: Page): Promise<string> {
    const deadline = Date.now() + this.limits.conversationMs;
    for (;;) {
      const conversation = conversationFromUrl(page.url());
      if (conversation !== undefined) return conversation;
      if (Date.now() >= deadline)
        throw failure("UPSTREAM_ERROR", "Perplexity answered, but the page never named the conversation.");
      await page.waitForTimeout(250);
    }
  }

  /** Opens Perplexity once and asks it, for `auth`. */
  private async accountKnown(): Promise<boolean> {
    await this.start();
    try {
      return await this.signedIn();
    } finally {
      await this.close();
    }
  }

  private async launchProfile(headless: boolean): Promise<void> {
    if ("Bun" in globalThis && this.launch === launchPerplexityContext) {
      throw new Error("mini-edith browser commands require Node.js. Run: bun run dev -- <args>");
    }
    const held = await this.acquire();
    let context: BrowserContext;
    try {
      // Perplexity answered headless Chromium 151 as it did a headed one, prompts included, unlike ChatGPT
      // (decision 011). The channel picks the full Chromium's own headless mode, not the separate headless shell.
      const { channel, executablePath } = this.config.browser;
      const browser = channel || executablePath ? this.config.browser : { channel: "chromium" };
      context = await measureAction("perplexity.launch", this.logger, () =>
        this.launch(this.config.perplexityProfile, { headless, ...browser }),
      );
    } catch {
      await held.release();
      throw failure("UPSTREAM_ERROR", launchMessage(this.config.browser));
    }
    this.held = held;
    this.context = context;
    this.hidden = headless;
    this.deliberateClose = false;
    context.once("close", () => {
      if (this.deliberateClose) return;
      void this.close();
      this.windowLost?.();
    });
    try {
      this.page = context.pages()[0] ?? (await context.newPage());
    } catch {
      await this.close();
      throw failure("UPSTREAM_ERROR", "The Perplexity browser opened without a page.");
    }
  }

  private async moveOutOfView(): Promise<void> {
    try {
      await placeOutOfView(this.requireContext(), this.requirePage());
    } catch {
      this.logger?.log({ level: "warn", message: "perplexity.window state could not be set" });
    }
  }

  private requirePage(): Page {
    if (!this.page) throw failure("PERPLEXITY_NOT_RUNNING", noBrowserMessage);
    return this.page;
  }

  private requireContext(): BrowserContext {
    if (!this.context) throw failure("PERPLEXITY_NOT_RUNNING", noBrowserMessage);
    return this.context;
  }

  private async acquire(): Promise<LockHandle> {
    await mkdir(this.config.perplexityProfile, { recursive: true, mode: 0o700 });
    return this.lock.acquire();
  }
}

function isAsk(url: string): boolean {
  const { origin, pathname } = new URL(url);
  return origin === appUrl && pathname === askPath;
}

function isOnPerplexity(url: string): boolean {
  try {
    return new URL(url).origin === appUrl;
  } catch {
    return false;
  }
}

function failure(code: MiniEdithErrorCode, message: string): MiniEdithError {
  return new MiniEdithError(code, message, { area });
}

function signedOut(): MiniEdithError {
  return failure(
    "PERPLEXITY_SIGNED_OUT",
    "Perplexity is not signed in. Run: mini-edith perplexity stop && mini-edith perplexity auth",
  );
}

/** What keeps the composer's files from being exactly the expected ones. */
function fileProblem(
  held: { names: readonly string[]; busy: boolean } | undefined,
  expected: readonly string[],
): string | undefined {
  if (!held) return "The files in Perplexity's composer could not be read.";
  const missing = [...expected];
  for (const name of held.names) {
    const index = missing.indexOf(name);
    if (index < 0) return `Perplexity's composer holds a file this prompt did not name: ${name}.`;
    missing.splice(index, 1);
  }
  if (missing.length > 0) return `Perplexity did not take the attached file ${missing[0]}.`;
  return held.busy ? "Perplexity did not finish uploading the attached files." : undefined;
}

/** Names the settings key that chose the browser, as the shared launch does, but not what Playwright said. */
function launchMessage({ channel, executablePath }: Config["browser"]): string {
  const key = channel ? "channel" : executablePath ? "executablePath" : undefined;
  return key === undefined
    ? "The Perplexity browser could not be launched. Install Chromium as described in " +
        "https://github.com/tranphucbol/mini-edith/blob/master/docs/guide/install.md#download-the-browser"
    : `The browser configured by "browser.${key}" could not be launched. ` +
        'Remove the "browser" settings block to use the Chromium mini-edith installs.';
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0].trim();
}

/** `work`, or a rejection once `timeoutMs` has passed. */
async function within<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("time is up")), timeoutMs);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}
