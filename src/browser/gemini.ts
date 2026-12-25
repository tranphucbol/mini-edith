import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page, type Response } from "playwright";
import type { Config } from "@/core/config.ts";
import { measureAction, type Logger } from "@/core/debug.ts";
import { MiniEdithError } from "@/core/errors.ts";
import {
  cookieFingerprint,
  geminiImportTarget,
  replaceImportedCookies,
  sessionCookieNames,
  type ImportedCookie,
} from "@/core/session/chromium-profile.ts";
import {
  createDirectoryLock,
  profileLockDirectory,
  type DirectoryLock,
  type LockHandle,
  type LockOwner,
} from "@/core/session/lock.ts";
import type { GeminiModelOption, GeminiUpload } from "@/services/gemini/daemon.ts";
import { passCheckInPlainBrowser, type ClearanceOptions, type ClearanceOutcome } from "./chatgpt-clearance.ts";
import { splitPromptLines } from "./chatgpt.ts";

/**
 * Owns the one headed Chromium profile that talks to Gemini, and nothing else.
 *
 * Like ChatGPT (decision 011) this drives the web app rather than calling an API: the app sends a turn
 * over a WebChannel whose protobuf bodies carry a BotGuard token only the page can mint. mini-edith types into
 * the page, waits for the answer in the DOM, and then reads the turn back through the app's own
 * `batchexecute` read, which is the record it verifies. See docs/decisions/019_gemini_prompting.md.
 */

const geminiOrigin = "https://gemini.google.com";
const appUrl = `${geminiOrigin}/app`;
/** Where the plain window signs in, landing on Gemini afterwards. */
export const signInUrl = `https://accounts.google.com/ServiceLogin?continue=${encodeURIComponent(appUrl)}`;
/** Google's session cookie; its presence on `.google.com` is what a signed-in profile carries. */
const sessionCookie = { name: "__Secure-1PSID", domain: "google.com" } as const;
/** A human signs in, possibly with a second factor, so the plain window waits this long. */
export const defaultSignInTimeoutMs = 300_000;

export const defaultTurnTimeoutMs = 300_000;
const composerTimeoutMs = 30_000;
const pickerTimeoutMs = 10_000;
const uploadTimeoutMs = 120_000;
const conversationUrlTimeoutMs = 15_000;

const noBrowserMessage = "The Gemini browser is not running. Start it with: mini-edith gemini serve";

/** Locale-independent selectors measured on the November 2026 web app; text is localized, ids are not. */
const selectors = {
  composer: 'rich-textarea div.ql-editor[contenteditable="true"]',
  modeButton: '[data-test-id="bard-mode-menu-button"]',
  modeOption: 'gem-menu-item[data-test-id^="bard-mode-option-"]',
  uploadMenu: "simplified-input-menu button",
  // The older menu carries a test id; the November 2026 redesign's overlay menu names its entry only by icon.
  uploadFiles:
    '[data-test-id="local-images-files-uploader-button"], gem-menu-item:has(mat-icon[fonticon="attach_file"])',
  filePreview: "uploader-file-preview",
  response: "model-response",
  query: "user-query",
  dialog: 'mat-dialog-container[role="dialog"]',
  dialogBackdrop: ".cdk-overlay-backdrop-showing",
} as const;

const seenAttribute = "data-mini-edith-seen";

const modeOptionPrefix = "bard-mode-option-";

export const unusualTrafficMessage =
  "Google is asking this profile to prove it is not a robot (google.com/sorry), usually after many launches " +
  "in a short time. Wait a while and retry; it clears by itself.";

/** Google's rate-limit interstitial, which replaces the app after too many requests from one client. */
export function isUnusualTrafficPage(url: string): boolean {
  try {
    const parsed = new URL(url);
    return /(^|\.)google\.com$/.test(parsed.hostname) && parsed.pathname.startsWith("/sorry");
  } catch {
    return false;
  }
}

/** Letters and digits only, lower-cased, so the prompt and its rendering compare despite formatting. */
export function promptLetters(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * The name `--model` takes for a picker label such as `3.5 Flash-Lite` or `4 Hydrogen`: the label without
 * its version, lower-cased and hyphenated, so `flash-lite` and `hydrogen`.
 *
 * Derived from the label rather than fixed, because Google renames and adds modes (`3.8 Flash` became
 * `4 Hydrogen` in November 2026 under the same mode id); a name without the version survives an upgrade.
 */
export function modelNameFromLabel(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/^\d+(?:\.\d+)*\s+/, "")
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}.-]/gu, "");
}

/** The conversation id in an `/app/<hex>` URL, in the `c_<hex>` form Gemini's records use. */
export function conversationFromUrl(url: string): string | undefined {
  const match = /\/app\/([0-9a-f]{8,64})(?:[/?#]|$)/.exec(url);
  return match ? `c_${match[1]}` : undefined;
}

interface PickerEntry {
  modeId: string;
  label: string;
  disabled: boolean;
  selected: boolean;
}

/**
 * Where the held window sits: asked for far beyond the bottom-right corner, which macOS clamps to a corner
 * sliver about 40 px square.
 *
 * Not minimized as ChatGPT's is: a minimized window produces no frames, and Gemini renders its mode picker
 * and an opened conversation's turns only on frames, so each took 20 to 35 s minimized against about 2 s
 * here. A window left mostly on screen would cover the user's work.
 */
const outOfViewBounds = { left: 100_000, top: 100_000, width: 1280, height: 900 } as const;

export type GeminiContextLauncher = (
  userDataDir: string,
  options: { headless: boolean } & Config["browser"],
) => Promise<BrowserContext>;

const launchGeminiContext: GeminiContextLauncher = (userDataDir, options) =>
  chromium.launchPersistentContext(userDataDir, options);

/** A daemon holds the profile for as long as it runs, so only a dead owner may be displaced. */
function createGeminiLock(profile: string): DirectoryLock {
  return createDirectoryLock({
    directory: profileLockDirectory(profile),
    timeoutMs: 0,
    retryMs: 1,
    stale: (owner, { isProcessAlive }) => !isProcessAlive(owner.pid),
    contended: (owner: LockOwner | undefined) => {
      const holder = owner ? ` (pid ${owner.pid})` : "";
      return new Error(
        `The Gemini browser profile is already held${holder}. ` +
          `Only one "mini-edith gemini serve" can run at a time; stop it with: mini-edith gemini stop`,
      );
    },
  });
}

export type GeminiAuthOutcome = "already-signed-in" | "signed-in";

export class GeminiBrowser {
  private context: BrowserContext | undefined;
  private page: Page | undefined;
  private held: LockHandle | undefined;
  private deliberateClose: BrowserContext | undefined;
  private windowLost: (() => void) | undefined;

  constructor(
    private readonly config: Config,
    private readonly logger?: Logger,
    private readonly launch: GeminiContextLauncher = launchGeminiContext,
    private readonly lock: DirectoryLock = createGeminiLock(config.geminiProfile),
    private readonly plainWindow: (options: ClearanceOptions) => Promise<ClearanceOutcome> = passCheckInPlainBrowser,
  ) {}

  /** Launches the profile out of view and opens Gemini. Does not require a signed-in session. */
  async start(): Promise<void> {
    if (this.context) return;
    await this.launchProfile();
    await measureAction("gemini.goto", this.logger, () =>
      this.requirePage().goto(appUrl, { waitUntil: "domcontentloaded" }),
    );
  }

  private async launchProfile(): Promise<void> {
    if ("Bun" in globalThis && this.launch === launchGeminiContext) {
      throw new Error("mini-edith browser commands require Node.js. Run: bun run dev -- <args>");
    }
    await mkdir(this.config.geminiProfile, { recursive: true, mode: 0o700 });
    const held = await this.lock.acquire();
    let context: BrowserContext;
    try {
      // Headed, as for ChatGPT: decision 011 rules out headless for a held web session.
      context = await measureAction("gemini.launch", this.logger, () =>
        this.launch(this.config.geminiProfile, { headless: false, ...this.config.browser }),
      );
    } catch (error) {
      await held.release();
      throw error;
    }
    this.context = context;
    this.held = held;
    context.once("close", () => {
      this.context = undefined;
      this.page = undefined;
      void held.release();
      if (this.deliberateClose !== context) this.windowLost?.();
    });
    this.page = context.pages()[0] ?? (await context.newPage());
    await this.moveOutOfView();
  }

  private async moveOutOfView(): Promise<void> {
    const context = this.requireContext();
    if (typeof context.newCDPSession !== "function") return;
    try {
      const cdp = await context.newCDPSession(this.requirePage());
      const { windowId } = await cdp.send("Browser.getWindowForTarget");
      // A window restored from a saved minimized or maximized state ignores bounds until it is normal.
      await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
      await cdp.send("Browser.setWindowBounds", { windowId, bounds: outOfViewBounds });
      await cdp.detach();
    } catch (error) {
      this.logger?.log({
        level: "warn",
        message: "gemini.window state could not be set",
        fields: { reason: firstLine(error) },
      });
    }
  }

  /**
   * Signs the profile in through an ordinary, unautomated window, as `mini-edith gemini auth`.
   *
   * Google refuses sign-in inside an automated browser, and a session copied from a browser that keeps
   * using it is revoked for both copies once the two rotate it. The bundled browser started without
   * Playwright on this profile signs in normally, and every automated launch afterwards stays signed in.
   * The window is closed once the session cookie reaches disk.
   */
  async authenticate(
    options: { refresh?: boolean; timeoutMs?: number; onWindow?: () => void } = {},
  ): Promise<GeminiAuthOutcome> {
    if (!options.refresh && (await this.storedSession())) {
      await this.start();
      try {
        if (await this.signedIn()) return "already-signed-in";
      } finally {
        await this.close();
      }
    }
    await mkdir(this.config.geminiProfile, { recursive: true, mode: 0o700 });
    const held = await this.lock.acquire();
    options.onWindow?.();
    let outcome: ClearanceOutcome;
    try {
      outcome = await measureAction("gemini.auth", this.logger, () =>
        this.plainWindow({
          profile: this.config.geminiProfile,
          launch: this.config.browser,
          logger: this.logger,
          timeoutMs: options.timeoutMs ?? defaultSignInTimeoutMs,
          target: { url: signInUrl, cookie: sessionCookie, area: "gemini" },
        }),
      );
    } finally {
      await held.release();
    }
    if (outcome !== "cleared") {
      throw new MiniEdithError(
        "GEMINI_SIGNED_OUT",
        outcome === "exited"
          ? "The sign-in window closed before Google signed in. Run mini-edith gemini auth again."
          : "Google sign-in did not finish in time. Run mini-edith gemini auth again.",
        { area: "gemini" },
      );
    }
    await this.start();
    try {
      if (await this.signedIn()) return "signed-in";
    } finally {
      await this.close();
    }
    throw new MiniEdithError("GEMINI_SIGNED_OUT", "Google signed in, but Gemini did not accept the session.", {
      area: "gemini",
    });
  }

  /** Whether the profile's cookie store already carries Google's session cookie, read without a launch. */
  private async storedSession(): Promise<boolean> {
    const store = join(this.config.geminiProfile, "Default", "Cookies");
    return (
      (await cookieFingerprint(store, sessionCookie.name, sessionCookie.domain).catch(() => undefined)) !== undefined
    );
  }

  /**
   * Writes a session imported from another browser into this profile, and reports what took.
   *
   * One open-and-close with no navigation, as for ChatGPT (decision 017): Chromium writes its cookie jar
   * on a clean close. Names, never values, come back.
   */
  async importSession(cookies: readonly ImportedCookie[]): Promise<{ sessionCookies: readonly string[] }> {
    await this.launchProfile();
    try {
      const context = this.requireContext();
      await measureAction("gemini.import", this.logger, () =>
        replaceImportedCookies(context, geminiImportTarget, cookies),
      );
      return {
        sessionCookies: sessionCookieNames(
          geminiImportTarget,
          await context.cookies(geminiImportTarget.session.origin),
        ),
      };
    } finally {
      await this.close();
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
    return page !== undefined && !page.isClosed() && isUnusualTrafficPage(page.url());
  }

  /**
   * Whether the page holds a signed-in session: the `at` token the app posts with every call is a string
   * only when Google recognized the account.
   */
  async signedIn(): Promise<boolean> {
    const page = this.requirePage();
    if (!page.url().startsWith(geminiOrigin)) return false;
    await page.waitForLoadState("domcontentloaded").catch(() => undefined);
    return page
      .evaluate(() => {
        const data = (globalThis as { WIZ_global_data?: Record<string, unknown> }).WIZ_global_data;
        return typeof data?.SNlM0e === "string";
      })
      .catch(() => false);
  }

  /** Every mode the picker offers, named as `--model` takes it. */
  async models(): Promise<GeminiModelOption[]> {
    const entries = await this.readPicker();
    await this.closePicker();
    return entries.map((entry) => ({
      model: modelNameFromLabel(entry.label),
      label: entry.label,
      modeId: entry.modeId,
      available: !entry.disabled,
      selected: entry.selected,
    }));
  }

  /**
   * Opens the mode picker and reads its entries, leaving it open.
   *
   * Each entry shows a localized description above the model's label (`.sublabel`, such as `3.5 Flash-Lite`)
   * and sometimes a localized badge; only the label and the mode id are read. An upsell entry, offered to an
   * account that cannot use it, counts as unavailable.
   */
  private async readPicker(): Promise<PickerEntry[]> {
    const page = this.requirePage();
    await this.composerReady();
    return measureAction("gemini.picker", this.logger, async () => {
      await page.locator(selectors.modeButton).first().click();
      await page.locator(selectors.modeOption).first().waitFor({ state: "visible", timeout: pickerTimeoutMs });
      return page.locator(selectors.modeOption).evaluateAll(
        (elements, prefix) =>
          elements.map((element) => {
            const html = element as HTMLElement;
            const testId = html.getAttribute("data-test-id") ?? "";
            const modeId = html.getAttribute("data-mode-id") ?? testId.slice(prefix.length);
            const sublabel = html.querySelector(".sublabel")?.textContent?.trim();
            const lines = (html.innerText || html.textContent || "")
              .split("\n")
              .map((line) => line.trim())
              .filter((line) => line !== "");
            return {
              modeId,
              label: sublabel || lines.find((line) => /^\d+(?:\.\d+)*\s+\S/.test(line)) || (lines.at(-1) ?? ""),
              disabled:
                html.getAttribute("aria-disabled") === "true" ||
                html.hasAttribute("disabled") ||
                html.classList.contains("disabled") ||
                modeId.startsWith("upsell"),
              selected: html.getAttribute("aria-checked") === "true" || html.classList.contains("selected"),
            };
          }),
        modeOptionPrefix,
      );
    });
  }

  private async closePicker(): Promise<void> {
    const page = this.requirePage();
    await page.keyboard.press("Escape");
    await page
      .locator(selectors.modeOption)
      .first()
      .waitFor({ state: "hidden", timeout: pickerTimeoutMs })
      .catch(() => undefined);
  }

  /**
   * Selects `model` in the picker every turn, or keeps the account's current mode when none is named, and
   * returns the mode id and label of the entry the turn goes out with.
   */
  private async selectModel(model: string | undefined): Promise<{ modeId: string; label: string }> {
    const page = this.requirePage();
    const entries = await this.readPicker();
    const entry =
      model === undefined
        ? entries.find((candidate) => candidate.selected)
        : entries.find((candidate) => modelNameFromLabel(candidate.label) === model);
    if (model === undefined || !entry || entry.disabled) {
      await this.closePicker();
      if (entry && !entry.disabled) return { modeId: entry.modeId, label: entry.label };
      const offered = entries
        .filter((candidate) => !candidate.disabled)
        .map((candidate) => modelNameFromLabel(candidate.label));
      throw new MiniEdithError(
        "GEMINI_MODEL_UNAVAILABLE",
        model === undefined
          ? "Gemini shows no selected model. Choose one with --model; see: mini-edith gemini models"
          : `model ${model} is not available on this account. Choose one of: ${offered.join(", ")}`,
        { area: "gemini" },
      );
    }
    await page.locator(`${selectors.modeOption}[data-test-id="${modeOptionPrefix}${entry.modeId}"]`).first().click();
    await page
      .locator(selectors.modeOption)
      .first()
      .waitFor({ state: "hidden", timeout: pickerTimeoutMs })
      .catch(() => page.keyboard.press("Escape"));
    return { modeId: entry.modeId, label: entry.label };
  }

  private async composerReady(): Promise<void> {
    const page = this.requirePage();
    try {
      await page.locator(selectors.composer).first().waitFor({ state: "visible", timeout: composerTimeoutMs });
      await this.dismissDialog();
    } catch (error) {
      if (isUnusualTrafficPage(page.url())) {
        throw new MiniEdithError("UPSTREAM_ERROR", unusualTrafficMessage, { area: "gemini", cause: error });
      }
      if (!(await this.signedIn())) {
        throw new MiniEdithError("GEMINI_SIGNED_OUT", "Gemini is not signed in. Run: mini-edith gemini auth", {
          area: "gemini",
          cause: error,
        });
      }
      throw new Error("The Gemini composer did not appear. Rerun with --debug to see the page.", { cause: error });
    }
  }

  /**
   * Closes a modal Gemini lays over the app, such as the card inviting the account to connect Google apps,
   * whose backdrop otherwise swallows every click. Escape declines it without changing the account.
   */
  private async dismissDialog(): Promise<void> {
    const page = this.requirePage();
    const backdrop = page.locator(selectors.dialogBackdrop);
    if ((await backdrop.count().catch(() => 0)) === 0) return;
    if (
      (await page
        .locator(selectors.dialog)
        .count()
        .catch(() => 0)) === 0
    )
      return;
    await page.keyboard.press("Escape").catch(() => undefined);
    await backdrop
      .first()
      .waitFor({ state: "detached", timeout: pickerTimeoutMs })
      .catch(() =>
        this.logger?.log({ level: "warn", message: "gemini.dialog did not close", fields: { url: page.url() } }),
      );
  }

  /** Positions the page on a fresh chat, or on `conversation`, and checks it landed there. */
  async open(conversation?: string): Promise<void> {
    const hex = conversation?.replace(/^c_/, "");
    const target = hex ? `${appUrl}/${hex}` : appUrl;
    await measureAction("gemini.open", this.logger, async () => {
      const page = this.requirePage();
      // Gemini holds long-lived connections open, so networkidle never settles, and the DOM is no signal
      // either: an old conversation's turns can render seconds late. The app has the conversation once its
      // own `hNvQHb` read answers; an unreachable one navigates away from its address instead.
      const loaded = hex
        ? page
            .waitForResponse((response) => response.url().includes("rpcids=hNvQHb"), {
              timeout: composerTimeoutMs,
            })
            .catch(() => undefined)
        : Promise.resolve(undefined);
      await measureAction("gemini.goto", this.logger, () => page.goto(target, { waitUntil: "domcontentloaded" }));
      await loaded;
      if (conversation && conversationFromUrl(page.url()) !== conversation) {
        throw new Error(
          `Gemini did not land on conversation ${conversation}; it is likely deleted or unreachable. ` +
            "Rerun without --continue to start a new conversation.",
        );
      }
      await this.composerReady();
    });
  }

  /** Selects the model, attaches the files, sends the prompt, and waits for the answer to finish. */
  async ask(
    prompt: string,
    options: { model?: string; files: readonly GeminiUpload[]; timeoutMs?: number },
  ): Promise<{ conversation: string; modeId: string; label: string; elapsedMs: number }> {
    const page = this.requirePage();
    const started = Date.now();
    await this.composerReady();
    const selected = await this.selectModel(options.model);
    if (options.files.length > 0) await this.attach(options.files);
    // An opened conversation's earlier turns can render late, possibly while this turn is answered, so a
    // response count cannot tell this turn apart. The turn is done when the last prompt shown is this one
    // and the last response, which was not on the page before sending, has finished.
    await page.evaluate(
      ({ response, seen }) => {
        document.querySelectorAll(response).forEach((element) => element.setAttribute(seen, ""));
      },
      { response: selectors.response, seen: seenAttribute },
    );
    await this.typePrompt(page, prompt);
    const timeoutMs = options.timeoutMs ?? defaultTurnTimeoutMs;
    await measureAction("gemini.answer", this.logger, async () => {
      try {
        await page.waitForFunction(
          ({ response, query, seen, letters }) => {
            const responses = document.querySelectorAll(response);
            const last = responses[responses.length - 1];
            if (!last || last.hasAttribute(seen) || last.querySelector(".response-footer.complete") === null) {
              return false;
            }
            const queries = document.querySelectorAll(query);
            const shown = (queries[queries.length - 1]?.textContent ?? "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
            return shown.includes(letters);
          },
          {
            response: selectors.response,
            query: selectors.query,
            seen: seenAttribute,
            letters: promptLetters(prompt).slice(0, 60),
          },
          { timeout: timeoutMs, polling: 500 },
        );
      } catch (error) {
        throw new Error(`Gemini did not finish answering within ${Math.round(timeoutMs / 1000)}s.`, { cause: error });
      }
    });
    const conversation = await this.currentConversation(page);
    return { conversation, modeId: selected.modeId, label: selected.label, elapsedMs: Date.now() - started };
  }

  /** The conversation the page is on; a new chat gains its `/app/<hex>` URL shortly after the first turn. */
  private async currentConversation(page: Page): Promise<string> {
    const deadline = Date.now() + conversationUrlTimeoutMs;
    for (;;) {
      const conversation = conversationFromUrl(page.url());
      if (conversation) return conversation;
      if (Date.now() >= deadline) throw new Error("Gemini answered, but the page never named the conversation.");
      await page.waitForTimeout(250);
    }
  }

  /**
   * Attaches files through the app's own file chooser, and waits until each one is processed.
   *
   * A chip appearing is not enough: the prompt must not be sent before Gemini has accepted every upload,
   * so the wait counts the app's `ProcessFile` responses as well as the chips.
   */
  private async attach(files: readonly GeminiUpload[]): Promise<void> {
    const page = this.requirePage();
    await measureAction(`gemini.attach ${files.length}`, this.logger, async () => {
      let processed = 0;
      const failures: string[] = [];
      const onResponse = (response: Response): void => {
        if (!response.url().includes("/ProcessFile")) return;
        processed += 1;
        if (!response.ok()) failures.push(String(response.status()));
      };
      page.on("response", onResponse);
      try {
        const previews = await page.locator(selectors.filePreview).count();
        await page.locator(selectors.uploadMenu).first().click({ timeout: pickerTimeoutMs });
        const chooser = page.waitForEvent("filechooser", { timeout: pickerTimeoutMs });
        // Awaited only after the click; a rejection while the click still waits must not go unhandled.
        chooser.catch(() => undefined);
        // The page keeps a hidden copy of the menu's entries beside the composer; only the opened one works.
        await page.locator(selectors.uploadFiles).filter({ visible: true }).first().click({ timeout: pickerTimeoutMs });
        await (
          await chooser
        ).setFiles(
          files.map((file) => ({
            name: file.name,
            mimeType: file.mimeType ?? "application/octet-stream",
            buffer: file.buffer,
          })),
        );
        const deadline = Date.now() + uploadTimeoutMs;
        while (
          processed < files.length ||
          (await page.locator(selectors.filePreview).count()) < previews + files.length
        ) {
          if (failures.length > 0) throw new Error(`Gemini refused an attached file (HTTP ${failures.join(", ")}).`);
          if (Date.now() >= deadline) {
            throw new Error(`Gemini did not finish processing the attached files within ${uploadTimeoutMs / 1000}s.`);
          }
          await page.waitForTimeout(250);
        }
        if (failures.length > 0) throw new Error(`Gemini refused an attached file (HTTP ${failures.join(", ")}).`);
      } finally {
        page.off("response", onResponse);
      }
    });
  }

  private async typePrompt(page: Page, prompt: string): Promise<void> {
    await measureAction("gemini.type", this.logger, async () => {
      const composer = page.locator(selectors.composer).first();
      await composer.click();
      // Line by line with Shift+Enter between, because Enter sends; see `typePrompt` in chatgpt.ts.
      for (const [index, line] of splitPromptLines(prompt).entries()) {
        if (index > 0) await page.keyboard.press("Shift+Enter");
        if (line !== "") await composer.pressSequentially(line, { delay: 5 });
      }
      await page.keyboard.press("Enter");
    });
  }

  /**
   * Calls the app's `batchexecute` endpoint from inside the page, with the page's own `at` token.
   *
   * Only the two read RPCs the service names reach here; the page carries every credential, so nothing
   * from the cookie jar ever leaves the browser.
   */
  async batchexecute(rpc: string, payload: unknown, conversation?: string): Promise<string> {
    const page = this.requirePage();
    if (!page.url().startsWith(geminiOrigin)) {
      await page.goto(appUrl, { waitUntil: "domcontentloaded" });
    }
    const request = JSON.stringify([[[rpc, JSON.stringify(payload), null, "generic"]]]);
    const sourcePath = conversation ? `/app/${conversation.replace(/^c_/, "")}` : "/app";
    const result = await measureAction(`gemini.batchexecute ${rpc}`, this.logger, () =>
      page.evaluate(
        async ({ rpc: id, request: body, sourcePath: path }) => {
          const data = (globalThis as { WIZ_global_data?: Record<string, unknown> }).WIZ_global_data;
          if (!data || typeof data.SNlM0e !== "string") return { signedOut: true, status: 0, body: "" };
          const query = new URLSearchParams({
            rpcids: id,
            "source-path": path,
            bl: typeof data.cfb2h === "string" ? data.cfb2h : "",
            "f.sid": typeof data.FdrFJe === "string" ? data.FdrFJe : "",
            hl: typeof data.TuX5cc === "string" && data.TuX5cc !== "" ? data.TuX5cc : "en",
            _reqid: String(100_000 + Math.floor(Math.random() * 900_000)),
            rt: "c",
          });
          const response = await fetch(`/_/BardChatUi/data/batchexecute?${query.toString()}`, {
            method: "POST",
            credentials: "include",
            headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
            body: new URLSearchParams({ "f.req": body, at: data.SNlM0e }).toString(),
          });
          return { signedOut: false, status: response.status, body: await response.text() };
        },
        { rpc, request, sourcePath },
      ),
    );
    if (result.signedOut) {
      throw new MiniEdithError("GEMINI_SIGNED_OUT", "Gemini is not signed in. Run: mini-edith gemini auth", {
        area: "gemini",
      });
    }
    if (result.status !== 200) throw new Error(`Gemini ${rpc} answered HTTP ${result.status}`);
    return result.body;
  }

  async close(): Promise<void> {
    const context = this.context;
    if (!context) {
      await this.held?.release();
      this.held = undefined;
      return;
    }
    this.deliberateClose = context;
    await measureAction("gemini.close", this.logger, () => context.close());
    await this.held?.release();
    this.held = undefined;
  }

  private requirePage(): Page {
    if (!this.page) throw new Error(noBrowserMessage);
    return this.page;
  }

  private requireContext(): BrowserContext {
    if (!this.context) throw new Error(noBrowserMessage);
    return this.context;
  }
}

function firstLine(error: unknown): string {
  return error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error);
}
