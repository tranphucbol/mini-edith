import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { BrowserContext, CDPSession, Cookie } from "playwright";
import type { ClearanceOptions, ClearanceOutcome } from "@/browser/chatgpt-clearance.ts";
import {
  attachmentNameMatches,
  ChatGptBrowser,
  cloudflareChallengeMessage,
  isCloudflareChallenge,
  isUploadStep,
  rewriteUploadProcessing,
  withoutRetrievalIndexing,
  missingAttachments,
  pillPrefixes,
  composerMismatch,
  promptLoss,
  readComposerText,
  sentAttachments,
  splitPromptLines,
  stripPillPrefix,
  submitMethods,
  submitRefusedMessage,
  tapTurnStream,
  type AskOptions,
  type ChatGptContextLauncher,
} from "@/browser/chatgpt.ts";
import type { Config } from "@/core/config.ts";
import type { LogRecord, Logger } from "@/core/debug.ts";
import { MiniEdithError } from "@/core/errors.ts";
import type { DirectoryLock } from "@/core/session/lock.ts";
import { testConfig } from "../cli/harness.ts";
import { composerEvaluate, toolMenuText, type ToolMenuOptions } from "./harness.ts";

/**
 * These pin the two faults that only a live run against ChatGPT exposed: a logged-out profile is served a
 * composer, so the DOM is not proof of a session, and the session token is stored chunked, so an exact
 * cookie-name match reports every signed-in profile as anonymous.
 */

const csrfCookie = { name: "__Host-next-auth.csrf-token", value: "abc" };
const deviceCookie = { name: "oai-did", value: "def" };
const chunkedSession = [
  { name: "__Secure-next-auth.session-token.0", value: "first-half" },
  { name: "__Secure-next-auth.session-token.1", value: "second-half" },
];

interface Harness {
  browser: ChatGptBrowser;
  cookieReads: string[];
  composerWaits: number;
  /** The window state requested after each launch, in order, so a window swap is observable. */
  windowStates: string[];
  lock: string[];
  /** Every context handed out, so a test can close the live one the way a human closes the window. */
  contexts: BrowserContext[];
}

/**
 * Release is idempotent, matching the real `LockHandle`. The subject leans on that: closing a context
 * fires the `close` handler's release and then `close()` releases again, and only one removal happens.
 */
function fakeLock(events: string[] = []): DirectoryLock {
  return {
    acquire: async () => {
      events.push("acquire");
      let releasedOnce = false;
      return {
        release: async () => {
          if (releasedOnce) return;
          releasedOnce = true;
          events.push("release");
        },
      };
    },
  };
}

/**
 * A context exposing only what `ChatGptBrowser` calls. `cookies` is a generator so a test can model the
 * jar changing between polls, which is exactly what a human completing sign-in does. `newCDPSession`
 * records the requested window bounds, which is how hiding the window is observed.
 */
function fakeContext(
  jar: () => Array<{ name: string; value: string }>,
  composer: () => Promise<void>,
  reads: string[],
  waits: { count: number },
  windowStates: string[],
  location: () => { url: string; title: string } = () => ({ url: "https://chatgpt.com/", title: "ChatGPT" }),
): BrowserContext {
  const page = {
    goto: async () => null,
    waitForLoadState: async () => undefined,
    url: () => location().url,
    title: async () => location().title,
    waitForTimeout: async (ms: number) => {
      await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5)));
    },
    locator: () => {
      const composerLocator = {
        first: () => ({
          waitFor: async () => {
            waits.count += 1;
            await composer();
          },
        }),
      };
      return { ...composerLocator, filter: () => composerLocator };
    },
  };
  // Playwright fires `close` when the context closes, and that handler is what clears the subject's
  // reference, so a relaunch only works if the fake models the same ordering.
  const onClose: Array<() => void> = [];
  return {
    cookies: async (url: string) => {
      reads.push(url);
      return jar() as Cookie[];
    },
    once: (event: string, handler: () => void) => {
      if (event === "close") onClose.push(handler);
    },
    close: async () => {
      for (const handler of onClose.splice(0)) handler();
    },
    pages: () => [page],
    newPage: async () => page,
    newCDPSession: async () => ({
      send: async (method: string, params?: { bounds?: { windowState?: string } }) => {
        if (method === "Browser.getWindowForTarget") return { windowId: 1 };
        if (method === "Browser.setWindowBounds" && params?.bounds?.windowState) {
          windowStates.push(params.bounds.windowState);
        }
        return {};
      },
      detach: async () => undefined,
    }),
  } as unknown as BrowserContext;
}

describe("chatgpt browser session", () => {
  let profile: string;

  beforeEach(async () => {
    profile = await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-"));
  });

  afterEach(async () => {
    await rm(profile, { recursive: true, force: true });
  });

  async function harness(
    jar: () => Array<{ name: string; value: string }>,
    composer: () => Promise<void> = async () => undefined,
    location?: () => { url: string; title: string },
    clearance: (options: ClearanceOptions) => Promise<ClearanceOutcome> = async () => "cleared",
  ): Promise<Harness> {
    const cookieReads: string[] = [];
    const waits = { count: 0 };
    const windowStates: string[] = [];
    const lock: string[] = [];
    const config: Config = { ...testConfig, chatgptProfile: profile };
    const contexts: BrowserContext[] = [];
    const launch: ChatGptContextLauncher = async () => {
      const context = fakeContext(jar, composer, cookieReads, waits, windowStates, location);
      contexts.push(context);
      return context;
    };
    const browser = new ChatGptBrowser(config, undefined, launch, fakeLock(lock), clearance);
    await browser.start();
    return {
      browser,
      cookieReads,
      windowStates,
      lock,
      contexts,
      get composerWaits() {
        return waits.count;
      },
    };
  }

  test("reports an anonymous profile as signed out even though the composer renders", async () => {
    // The bug this pins: ChatGPT serves a composer to logged-out visitors, so the daemon reported ready
    // and every prompt then hung until its timeout.
    const fixture = await harness(() => [csrfCookie, deviceCookie]);
    expect(await fixture.browser.signedIn(50)).toBe(false);
    expect(fixture.cookieReads).toEqual(["https://chatgpt.com"]);
    expect(fixture.composerWaits).toBe(0);
  });

  test("accepts the session token stored as numbered chunks", async () => {
    // The token exceeds the 4 KB cookie limit, so it is never present under its bare name.
    const fixture = await harness(() => [csrfCookie, ...chunkedSession]);
    expect(await fixture.browser.signedIn(50)).toBe(true);
    expect(fixture.composerWaits).toBe(1);
  });

  test("ignores a session cookie with an empty value", async () => {
    const fixture = await harness(() => [{ name: "__Secure-next-auth.session-token.0", value: "" }]);
    expect(await fixture.browser.signedIn(50)).toBe(false);
  });

  test("reports signed out when the session exists but the composer never appears", async () => {
    const fixture = await harness(
      () => chunkedSession,
      async () => {
        throw new Error("timeout waiting for locator");
      },
    );
    expect(await fixture.browser.signedIn(50)).toBe(false);
  });

  test("waits for the session cookie to appear while a human signs in", async () => {
    let polls = 0;
    const fixture = await harness(() => {
      polls += 1;
      return polls < 3 ? [csrfCookie] : chunkedSession;
    });
    expect(await fixture.browser.waitForSignIn(5_000)).toBe(true);
    expect(polls).toBeGreaterThanOrEqual(3);
  });

  test("gives up waiting when no session cookie ever appears", async () => {
    const fixture = await harness(() => [csrfCookie]);
    expect(await fixture.browser.waitForSignIn(30)).toBe(false);
  });

  test("refuses to send a prompt without a session rather than hanging", async () => {
    const fixture = await harness(() => [csrfCookie]);
    await expect(fixture.browser.ask("hello", { search: true })).rejects.toThrow(
      /ChatGPT is not signed in. Run "mini-edith chatgpt serve"/,
    );
  });

  test("releases the profile lock when the launch fails", async () => {
    const events: string[] = [];
    const config: Config = { ...testConfig, chatgptProfile: profile };
    const launch: ChatGptContextLauncher = async () => {
      throw new Error("Chromium refused to start");
    };
    const browser = new ChatGptBrowser(config, undefined, launch, fakeLock(events));
    await expect(browser.start()).rejects.toThrow("Chromium refused to start");
    expect(events).toEqual(["acquire", "release"]);
  });

  test("minimizes by default so a held session is never seen", async () => {
    // Headless is refused by Cloudflare on this origin, and `--window-position` is overridden by the
    // profile's restored window placement, so minimizing is what actually hides the window.
    const fixture = await harness(() => chunkedSession);
    expect(fixture.windowStates).toEqual(["minimized"]);
  });

  test("launches a real visible window when one is asked for", async () => {
    const fixture = await harness(() => chunkedSession);
    await fixture.browser.relaunch(true);
    expect(fixture.windowStates).toEqual(["minimized", "normal"]);
  });

  test("minimizes again after sign-in, re-locking the profile each time", async () => {
    const fixture = await harness(() => chunkedSession);
    await fixture.browser.relaunch(true);
    await fixture.browser.relaunch(false);
    expect(fixture.windowStates).toEqual(["minimized", "normal", "minimized"]);
    // Each swap closes the old context before opening the new one, so the lock is never held twice.
    expect(fixture.lock).toEqual(["acquire", "release", "acquire", "release", "acquire"]);
  });

  test("announces a window closed by a human, so nothing outlives the browser", async () => {
    // The fault this pins: the daemon kept its socket bound after a human closed the window, so `serve`
    // answered "already running", `status` answered "not signed in", and only a prompt revealed the truth.
    const fixture = await harness(() => chunkedSession);
    const lost: number[] = [];
    fixture.browser.onWindowLost(() => lost.push(1));

    expect(await fixture.browser.started()).toBe(true);
    await fixture.contexts[0].close();

    expect(lost).toEqual([1]);
    expect(await fixture.browser.started()).toBe(false);
    // Not answered as "signed out": a gone window is a different fact, and it names the fix rather than
    // leaving a caller to conclude the account needs attention.
    await expect(fixture.browser.signedIn(50)).rejects.toThrow(
      "The ChatGPT browser is not started. Restart the session: mini-edith chatgpt stop && mini-edith chatgpt serve",
    );
  });

  test("does not read mini-edith's own close or window swap as a human closing the window", async () => {
    // `relaunch` closes a context deliberately on the way to opening the next one. Reading that as a
    // loss would stop the daemon in the middle of the sign-in it just opened a window for.
    const fixture = await harness(() => chunkedSession);
    const lost: string[] = [];
    fixture.browser.onWindowLost(() => lost.push("lost"));

    await fixture.browser.relaunch(true);
    await fixture.browser.relaunch(false);
    await fixture.browser.close();

    expect(lost).toEqual([]);
    expect(await fixture.browser.started()).toBe(false);
  });

  test("keeps announcing a lost window after a swap replaced the context", async () => {
    const fixture = await harness(() => chunkedSession);
    const lost: string[] = [];
    fixture.browser.onWindowLost(() => lost.push("lost"));

    await fixture.browser.relaunch(true);
    // The listener belongs to the session, not to the context that happened to be open when it was set.
    await fixture.contexts[1].close();

    expect(lost).toEqual(["lost"]);
  });

  test("reports a window still owned while a swap is in flight", async () => {
    const fixture = await harness(() => chunkedSession);
    const swap = fixture.browser.relaunch(true);
    // Without waiting the swap out, the closed context reads as a lost window and stops the session.
    const started = await fixture.browser.started();
    await swap;
    expect(started).toBe(true);
  });

  test("makes a prompt arriving mid swap wait for the new window", async () => {
    const fixture = await harness(() => chunkedSession);
    // Not awaited: this models a relaunch still in flight when the daemon dispatches a request.
    const swap = fixture.browser.relaunch(true);
    const signedIn = await fixture.browser.signedIn(50);
    await swap;
    // Without the barrier this reads the closed context and reports a signed-out session.
    expect(signedIn).toBe(true);
    expect(fixture.windowStates).toEqual(["minimized", "normal"]);
  });

  const challengePage = { url: "https://chatgpt.com/?__cf_chl_rt_tk=abc", title: "Just a moment..." };

  test("recognises Cloudflare's interstitial by its retry URL or its title", () => {
    expect(isCloudflareChallenge("https://chatgpt.com/?__cf_chl_rt_tk=abc", "chatgpt.com")).toBe(true);
    expect(isCloudflareChallenge("https://chatgpt.com/", "Just a moment...")).toBe(true);
    expect(isCloudflareChallenge("https://chatgpt.com/", "ChatGPT")).toBe(false);
  });

  test("reports a challenge, not a sign-out, when Cloudflare holds a signed-in profile", async () => {
    // The fault this pins: a valid imported session parked on "Just a moment..." was reported as signed
    // out, which sent the reader to re-import a session that was never the problem.
    const fixture = await harness(
      () => chunkedSession,
      async () => undefined,
      () => challengePage,
    );
    expect(await fixture.browser.readiness(50)).toBe("challenged");
    expect(await fixture.browser.signedIn(50)).toBe(false);
    expect(await fixture.browser.challenged()).toBe(true);
    // Answered before the composer wait, so a parked page does not pay the timeout to say so.
    expect(fixture.composerWaits).toBe(0);
  });

  test("refuses a prompt behind a challenge with the challenge", async () => {
    const fixture = await harness(
      () => chunkedSession,
      async () => undefined,
      () => challengePage,
    );
    await expect(fixture.browser.ask("hello", { search: true })).rejects.toThrow(cloudflareChallengeMessage);
  });

  test("still reports a missing session as signed out rather than as a challenge", async () => {
    const fixture = await harness(
      () => [csrfCookie],
      async () => undefined,
      () => challengePage,
    );
    expect(await fixture.browser.readiness(50)).toBe("signed-out");
  });

  /** A challenge that stands until a plain window has earned a clearance, as measured. */
  function clearedByPlainWindow(outcome: ClearanceOutcome = "cleared") {
    const state = { cleared: false, calls: [] as ClearanceOptions[] };
    return {
      state,
      location: () => (state.cleared ? { url: "https://chatgpt.com/", title: "ChatGPT" } : challengePage),
      clearance: async (options: ClearanceOptions) => {
        state.calls.push(options);
        state.cleared = outcome === "cleared";
        return outcome;
      },
    };
  }

  test("passes a challenge by lending the profile to a plain window, then reports ready", async () => {
    const plain = clearedByPlainWindow();
    const fixture = await harness(
      () => chunkedSession,
      async () => undefined,
      plain.location,
      plain.clearance,
    );
    expect(await fixture.browser.awaitReady()).toBe("ready");
    expect(plain.state.calls.map((call) => call.profile)).toEqual([profile]);
    // The held window is replaced, minimized like the one it replaces, and never shown for the challenge.
    expect(fixture.contexts).toHaveLength(2);
    expect(fixture.windowStates).toEqual(["minimized", "minimized"]);
    // The lock is held across the plain window, so no other serve can take the profile in between.
    expect(fixture.lock).toEqual(["acquire"]);
  });

  test("does not read the swap for a plain window as a human closing the window", async () => {
    const plain = clearedByPlainWindow();
    const fixture = await harness(
      () => chunkedSession,
      async () => undefined,
      plain.location,
      plain.clearance,
    );
    const lost: string[] = [];
    fixture.browser.onWindowLost(() => lost.push("lost"));
    await fixture.browser.open();
    expect(lost).toEqual([]);
    expect(await fixture.browser.started()).toBe(true);
    await fixture.browser.close();
    expect(fixture.lock).toEqual(["acquire", "release"]);
  });

  test("answers status during the plain window instead of waiting it out", async () => {
    let finish: () => void = () => undefined;
    const fixture = await harness(
      () => chunkedSession,
      async () => undefined,
      () => challengePage,
      () =>
        new Promise<ClearanceOutcome>((resolve) => {
          finish = () => resolve("timed-out");
        }),
    );
    const opening = fixture.browser.open().catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // No window exists at this moment; reading that as lost would stop the daemon mid-clearance.
    expect(await fixture.browser.started()).toBe(true);
    expect(await fixture.browser.readiness(50)).toBe("challenged");
    expect(await fixture.browser.challenged()).toBe(true);
    finish();
    expect(String(await opening)).toContain(cloudflareChallengeMessage);
  });

  test("keeps a window and fails with the challenge when the plain window does not clear it", async () => {
    const plain = clearedByPlainWindow("timed-out");
    const fixture = await harness(
      () => chunkedSession,
      async () => undefined,
      plain.location,
      plain.clearance,
    );
    await expect(fixture.browser.open()).rejects.toThrow(cloudflareChallengeMessage);
    expect(await fixture.browser.started()).toBe(true);
    expect(await fixture.browser.awaitReady()).toBe("challenged");
  });

  test("lends the profile only when the page is actually challenged", async () => {
    const plain = clearedByPlainWindow();
    const fixture = await harness(
      () => chunkedSession,
      async () => undefined,
      undefined,
      plain.clearance,
    );
    await fixture.browser.open();
    expect(plain.state.calls).toEqual([]);
    expect(fixture.contexts).toHaveLength(1);
  });

  test("checks the account session without waiting on the composer", async () => {
    // `serve` uses this to choose visibility, so it must not pay a composer timeout on a cold profile.
    const fixture = await harness(() => [csrfCookie]);
    expect(await fixture.browser.hasAccountSession()).toBe(false);
    expect(fixture.composerWaits).toBe(0);
  });
});

/**
 * A fuller fake for `open()` and `ask()`: it tracks every `goto`, every composer/tools-menu selector
 * touched, and lets a test control what `page.url()` reports after a navigation — independently of what
 * was requested — which is exactly the gap the follow-up guard was measured against: `/c/<bogus-id>`
 * renders the requested URL at `domcontentloaded` and only redirects to `/` once the app's own fetch
 * resolves. It also fires a fake conversation request the moment the prompt is submitted, and its
 * response shortly after, so `ask()` completes without a real network and never without a submit.
 */
interface AskFixture {
  browser: ChatGptBrowser;
  gotoUrls: string[];
  locatorCalls: string[];
  composerActions: string[];
  chosen: { name: string; mimeType: string; text: string }[];
  routes: string[];
  /** The timeout each click on the send button was given. */
  sendTimeouts: number[];
}

function fakeAskContext(options: {
  /**
   * Receives the text the composer accumulated, so a test can assert on the message the typed key
   * sequence actually builds rather than on a body it asserted into existence.
   */
  requestBody: (composed: string, attached: readonly string[]) => Record<string, unknown>;
  responseBody?: () => string;
  /** Overrides what `page.url()` reports after a `goto`; defaults to the URL just navigated to. */
  landedUrl?: (requested: string) => string;
  /** An unsent draft already in the composer, as a restart or an interrupted turn leaves behind. */
  draft?: string;
  /** What the composer keeps of the text it holds after each paste; everything by default. */
  keeps?: (text: string) => string;
  /** Whether a select-all and Backspace, counted from 0, leaves the text in place, as a caret in a code block does. */
  clearFails?: (round: number) => boolean;
  /** The composer's text cannot be read back once a prompt is in it. */
  unreadable?: boolean;
  /** How the tools menu and the transcript both offer the tool's label. */
  toolMenu?: ToolMenuOptions;
  /**
   * Serves the body only over CDP and cancels the request afterwards, as the page measured on Oct 5 2026
   * does: `response.text()` then fails the way Chrome fails it for a canceled request.
   */
  canceledStream?: boolean;
  /**
   * How the composer takes a submit. By default the send button and a bare Enter both send, as they do
   * for an ordinary prompt.
   */
  submit?: {
    /**
     * "missing" models a build whose send button no selector matches: the click times out. "waits" does
     * the same and takes the time the click was given.
     */
    sendButton?: "sends" | "missing" | "waits";
    /**
     * Models the `@` mention suggestion measured on Nov 11 2026: it swallows a bare Enter, leaving the
     * prompt in the composer, until Escape releases it. The send button is unaffected.
     */
    mentionHoldsEnter?: boolean;
    /** Nothing sends at all, so every submit attempt leaves the prompt sitting in the composer. */
    refuses?: boolean;
    /** The window goes away while the submit is being checked. */
    windowCloses?: boolean;
    /** The request leaves the page and no response ever comes. */
    neverAnswers?: boolean;
    /** An open mention list that Escape does not close: Enter puts this entry in place of the mention. */
    enterPicks?: string;
    /** The entry goes in as a pill, which `innerText` shows and the composer's own text does not. */
    enterPicksPill?: boolean;
    /** The first click is taken only after the wait for it has ended. */
    acceptsLate?: boolean;
  };
  /**
   * How the composer takes files, modelled on the upload measured on Nov 14 2026: per file a
   * `POST /backend-api/files`, a `PUT` of the bytes, and a `process_upload_stream` the page aborts after
   * its 200, with a tile per file named as the account's file library numbers it.
   */
  upload?: {
    /** Tiles an interrupted turn left in the composer before this one. */
    leftoverTiles?: string[];
    /** A tile's remove button does nothing. */
    stuckTiles?: boolean;
    /** Tiles the page adds by itself once the prompt is in the composer. */
    strayTile?: string;
    /** The status `POST /backend-api/files` answers; 200 by default. */
    registerStatus?: number;
    /** The selection starts no upload at all, as one file over chatgpt.com's count does. */
    startsNothing?: boolean;
    /** The library already holds a file of each name, so tiles come back as `name(5).ext`. */
    numbered?: boolean;
  };
}): {
  context: BrowserContext;
  gotoUrls: string[];
  locatorCalls: string[];
  composerActions: string[];
  chosen: { name: string; mimeType: string; text: string }[];
  routes: string[];
  sendTimeouts: number[];
} {
  const gotoUrls: string[] = [];
  const locatorCalls: string[] = [];
  const composerActions: string[] = [];
  const chosen: { name: string; mimeType: string; text: string }[] = [];
  const routes: string[] = [];
  const sendTimeouts: number[] = [];
  const tiles = [...(options.upload?.leftoverTiles ?? [])];
  const pageHandlers = new Map<string, Set<(event: unknown) => void>>();
  const emit = (event: string, value: unknown): void => {
    for (const handler of pageHandlers.get(event) ?? []) handler(value);
  };
  const network = (method: string, url: string, status: number, aborted: boolean): void => {
    const request = {
      method: () => method,
      url: () => url,
      failure: () => (aborted ? { errorText: "net::ERR_ABORTED" } : null),
    };
    emit("request", request);
    emit("response", { request: () => request, url: () => url, ok: () => status < 300, status: () => status });
    emit(aborted ? "requestfailed" : "requestfinished", request);
  };
  const library = (name: string): string =>
    options.upload?.numbered ? name.replace(/(\.[^.]*)?$/, (ext) => `(5)${ext}`) : name;
  const chooser = {
    setFiles: async (files: { name: string; mimeType: string; buffer: Buffer }[]) => {
      composerActions.push(`files:${files.map((file) => file.name).join(",")}`);
      for (const file of files) chosen.push({ name: file.name, mimeType: file.mimeType, text: file.buffer.toString() });
      if (options.upload?.startsNothing) return;
      // Answered 429 on the live follow-up whose file still uploaded and was sent.
      network("POST", "https://chatgpt.com/backend-api/files/upload_reservations", 429, false);
      for (const file of files) {
        const registered = options.upload?.registerStatus ?? 200;
        network("POST", "https://chatgpt.com/backend-api/files", registered, false);
        if (registered >= 300) return;
        network("PUT", "https://sdmntprwestus.oaiusercontent.com/files/1/raw", 201, false);
        network("POST", "https://chatgpt.com/backend-api/files/process_upload_stream", 200, true);
        tiles.push(library(file.name));
      }
    },
  };
  const tileLocator = {
    count: async () => tiles.length,
    first: () => ({
      dispatchEvent: async (type: string) => {
        composerActions.push(`${type}:remove:${tiles[0]}`);
        if (!options.upload?.stuckTiles) tiles.shift();
      },
    }),
    evaluateAll: async <T>(select: (nodes: Element[]) => T) =>
      select(tiles.map((name) => ({ getAttribute: () => `Remove ${name}` })) as unknown as Element[]),
  };
  let currentUrl = "https://chatgpt.com/";
  const handlers = new Map<string, (event: unknown) => void>();
  /**
   * Models the composer the way the real one behaves: pasted text appends, a paste of 10,000 UTF-16 units
   * or more becomes a file instead, as an ordinary paste does, and a bare Enter sends what has accumulated.
   */
  let composed = options.draft ?? "";
  let sentText: string | undefined;
  let clearRound = 0;
  let pill = "";
  let acceptsLate = false;
  const evaluate = composerEvaluate({
    text: () => {
      if (options.unreadable && composed !== "") throw new Error("locator.evaluate: Timeout 2000ms exceeded.");
      if (acceptsLate) send();
      return composed;
    },
    paste: (text, plain) => {
      composerActions.push(`${plain ? "paste" : "paste with links"}:${text}`);
      if (options.upload?.strayTile !== undefined) tiles.push(options.upload.strayTile);
      if (text.length >= 10_000) tiles.push("Pasted text.txt");
      else composed = options.keeps ? options.keeps(composed + text) : composed + text;
    },
  });
  /** Whether a select-all is pending, so a following Backspace clears the draft rather than one character. */
  let selectedAll = false;
  /** Whether Escape has released the mention suggestion `submit.mentionHoldsEnter` models. */
  let mentionReleased = false;
  const responseText = (): string => (options.responseBody ? options.responseBody() : "data: [DONE]\n");
  const cdpEmitters: Array<(event: string, params: object) => void> = [];

  /**
   * Sends what has accumulated, as ChatGPT does: the composer empties, the conversation request leaves
   * the page at once, and its response arrives shortly after. Only the first send is a turn.
   */
  const send = (): void => {
    if (options.submit?.refuses) return;
    const first = sentText === undefined;
    sentText ??= composed;
    composed = "";
    if (!first) return;
    const attached = tiles.splice(0);
    const request = {
      method: () => "POST",
      url: () => "https://chatgpt.com/backend-api/f/conversation",
      postData: () => JSON.stringify(options.requestBody(sentText ?? "", attached)),
    };
    handlers.get("request")?.(request);
    if (options.submit?.neverAnswers) return;
    setTimeout(() => {
      const response = {
        request: () => request,
        url: () => "https://chatgpt.com/backend-api/f/conversation",
        text: async () => {
          if (options.canceledStream) {
            throw new Error(
              "response.text: Protocol error (Network.getResponseBody): No data found for resource with given identifier",
            );
          }
          return responseText();
        },
      };
      for (const emit of cdpEmitters) {
        emit("Network.requestWillBeSent", conversationRequest);
        emit("Network.responseReceived", { requestId: "r1" });
      }
      handlers.get("response")?.(response);
      setTimeout(() => {
        for (const emit of cdpEmitters) {
          emit("Network.loadingFailed", { requestId: "r1", errorText: "net::ERR_ABORTED", canceled: true });
        }
      }, 1);
    }, 5);
  };

  /** A bare Enter sends whatever has accumulated, unless a mention suggestion is holding it. */
  const pressEnter = (): void => {
    if (options.submit?.enterPicks !== undefined) {
      if (options.submit.enterPicksPill) pill = options.submit.enterPicks;
      composed = composed.replace(/@\w*$/, options.submit.enterPicksPill ? "" : options.submit.enterPicks);
      return;
    }
    if (options.submit?.mentionHoldsEnter && !mentionReleased) return;
    send();
  };

  const sendLocator = {
    first: () => ({
      click: async ({ timeout }: { timeout: number }) => {
        composerActions.push("click:send");
        sendTimeouts.push(timeout);
        if (options.submit?.sendButton === "missing" || options.submit?.sendButton === "waits") {
          if (options.submit.sendButton === "waits") await new Promise((resolve) => setTimeout(resolve, timeout));
          throw new Error("locator.click: Timeout 3000ms exceeded.");
        }
        if (options.submit?.acceptsLate) acceptsLate = true;
        else send();
      },
    }),
  };

  const composerLocator = {
    first: () => ({
      click: async () => {
        composerActions.push("click");
      },
      evaluate,
      focus: async () => {
        composerActions.push("focus");
      },
      innerText: async () => pill + composed,
      waitFor: async () => undefined,
    }),
  };

  const page = {
    goto: async (url: string) => {
      gotoUrls.push(url);
      currentUrl = options.landedUrl ? options.landedUrl(url) : url;
      return null;
    },
    url: () => currentUrl,
    waitForLoadState: async () => undefined,
    waitForTimeout: async () => {
      if (options.submit?.windowCloses) throw new Error("page.waitForTimeout: Target page has been closed");
    },
    locator: (selector: string) => {
      locatorCalls.push(selector);
      if (selector.includes("data-composer-attachments")) return tileLocator;
      const matched = selector.includes('button[type="submit"]') ? sendLocator : composerLocator;
      // Every control here is on screen, so the visible filter keeps the same one.
      return { ...matched, filter: () => matched };
    },
    getByRole: (_role: string, roleOptions: { name: string | RegExp }) => {
      const role = {
        filter: () => role,
        first: () => ({
          click: async () => {
            composerActions.push(`click:role:${String(roleOptions.name)}`);
          },
        }),
      };
      return role;
    },
    on: (event: string, handler: (event: unknown) => void) => {
      const handlers = pageHandlers.get(event) ?? new Set();
      handlers.add(handler);
      pageHandlers.set(event, handlers);
    },
    off: (event: string, handler: (event: unknown) => void) => {
      pageHandlers.get(event)?.delete(handler);
    },
    waitForEvent: async (event: string) => {
      if (event !== "filechooser") throw new Error(`unexpected wait for ${event}`);
      return chooser;
    },
    getByText: toolMenuText(composerActions, options.toolMenu),
    keyboard: {
      press: async (key: string) => {
        composerActions.push(`key:${key}`);
        if (key === "Enter") pressEnter();
        if (key === "Escape") mentionReleased = true;
        if (key === "ControlOrMeta+A") selectedAll = true;
        if (key === "Backspace" && selectedAll && !options.clearFails?.(clearRound++)) composed = "";
        if (key !== "ControlOrMeta+A") selectedAll = false;
      },
    },
  };

  const onClose: Array<() => void> = [];
  const context = {
    cookies: async () => chunkedSession,
    once: (event: string, handler: () => void) => {
      if (event === "close") onClose.push(handler);
    },
    close: async () => {
      for (const handler of onClose.splice(0)) handler();
    },
    pages: () => [page],
    newPage: async () => page,
    newCDPSession: async () => {
      if (!options.canceledStream) {
        let fetching = false;
        return {
          on: () => undefined,
          send: async (method: string, params?: { patterns?: Array<{ urlPattern: string }> }) => {
            if (method === "Fetch.enable") {
              fetching = true;
              routes.push(`fetch:${params?.patterns?.map((pattern) => pattern.urlPattern).join(",")}`);
            }
            return method === "Browser.getWindowForTarget" ? { windowId: 1 } : {};
          },
          detach: async () => {
            if (fetching) routes.push("detach");
          },
        };
      }
      const session = fakeCdp(responseText());
      cdpEmitters.push(session.emit);
      return session.cdp;
    },
    on: (event: string, handler: (event: unknown) => void) => {
      handlers.set(event, handler);
    },
    off: (event: string, handler: (event: unknown) => void) => {
      if (handlers.get(event) === handler) handlers.delete(event);
    },
  } as unknown as BrowserContext;

  return { context, gotoUrls, locatorCalls, composerActions, chosen, routes, sendTimeouts };
}

/**
 * A CDP session that records commands and lets a test emit Network events in the order Chrome does.
 * `streamResourceContent` answers with `buffered`, or rejects when `buffered` is undefined.
 */
function fakeCdp(buffered: string | undefined): {
  cdp: CDPSession;
  emit: (event: string, params: object) => void;
  sent: string[];
  detached: () => boolean;
} {
  const handlers = new Map<string, (params: never) => void>();
  const sent: string[] = [];
  let detached = false;
  const cdp = {
    on: (event: string, handler: (params: never) => void) => handlers.set(event, handler),
    send: async (method: string) => {
      sent.push(method);
      if (method !== "Network.streamResourceContent") return {};
      if (buffered === undefined) throw new Error("streaming unsupported");
      return { bufferedData: Buffer.from(buffered).toString("base64") };
    },
    detach: async () => {
      detached = true;
    },
  } as unknown as CDPSession;
  return {
    cdp,
    emit: (event, params) => handlers.get(event)?.(params as never),
    sent,
    detached: () => detached,
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const conversationRequest = {
  requestId: "r1",
  request: { method: "POST", url: "https://chatgpt.com/backend-api/f/conversation" },
};

describe("chatgpt turn stream tap", () => {
  test("a stream the page cancels after [DONE] still yields every byte, buffered and streamed", async () => {
    const fake = fakeCdp("event: delta_encoding\n");
    const tap = await tapTurnStream(fake.cdp, 1_000);
    fake.emit("Network.requestWillBeSent", {
      requestId: "p1",
      request: { method: "POST", url: "https://chatgpt.com/backend-api/f/conversation/prepare" },
    });
    fake.emit("Network.requestWillBeSent", conversationRequest);
    fake.emit("Network.responseReceived", { requestId: "r1" });
    await tick();
    fake.emit("Network.dataReceived", { requestId: "r1", data: Buffer.from("data: x\n\n").toString("base64") });
    fake.emit("Network.dataReceived", { requestId: "p1", data: Buffer.from("noise").toString("base64") });
    fake.emit("Network.dataReceived", { requestId: "r1", data: Buffer.from("data: [DONE]\n\n").toString("base64") });
    fake.emit("Network.loadingFailed", { requestId: "r1", errorText: "net::ERR_ABORTED", canceled: true });
    expect(await tap.body()).toBe("event: delta_encoding\ndata: x\n\ndata: [DONE]\n\n");
    expect(fake.sent).toEqual(["Network.enable", "Network.streamResourceContent"]);
  });

  test("chunks that arrive before streamResourceContent answers still follow the buffered data", async () => {
    const fake = fakeCdp("first ");
    const tap = await tapTurnStream(fake.cdp, 1_000);
    fake.emit("Network.requestWillBeSent", conversationRequest);
    fake.emit("Network.responseReceived", { requestId: "r1" });
    fake.emit("Network.dataReceived", { requestId: "r1", data: Buffer.from("data: [DONE]").toString("base64") });
    fake.emit("Network.loadingFinished", { requestId: "r1" });
    expect(await tap.body()).toBe("first data: [DONE]");
  });

  test("a failure before the terminator is a cut-off stream, not an answer", async () => {
    const fake = fakeCdp("data: half");
    const tap = await tapTurnStream(fake.cdp, 1_000);
    fake.emit("Network.requestWillBeSent", conversationRequest);
    fake.emit("Network.responseReceived", { requestId: "r1" });
    await tick();
    fake.emit("Network.loadingFailed", { requestId: "r1", errorText: "net::ERR_CONNECTION_RESET" });
    await expect(tap.body()).rejects.toThrow(/ended before it finished \(net::ERR_CONNECTION_RESET\)/);
  });

  test("a tap that cannot stream, or never saw the request, defers to response.text()", async () => {
    const unsupported = fakeCdp(undefined);
    const tap = await tapTurnStream(unsupported.cdp, 1_000);
    unsupported.emit("Network.requestWillBeSent", conversationRequest);
    unsupported.emit("Network.responseReceived", { requestId: "r1" });
    expect(await tap.body()).toBeUndefined();

    const unseen = await tapTurnStream(fakeCdp("").cdp, 1_000);
    expect(await unseen.body()).toBeUndefined();
  });

  test("detach releases the CDP session", async () => {
    const fake = fakeCdp("");
    const tap = await tapTurnStream(fake.cdp, 1_000);
    await tap.detach();
    expect(fake.detached()).toBe(true);
  });
});

describe("chatgpt browser turns", () => {
  let profile: string;

  beforeEach(async () => {
    profile = await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-turns-"));
  });

  afterEach(async () => {
    await rm(profile, { recursive: true, force: true });
  });

  async function askHarness(options: Parameters<typeof fakeAskContext>[0], logger?: Logger): Promise<AskFixture> {
    const { context, gotoUrls, locatorCalls, composerActions, chosen, routes, sendTimeouts } = fakeAskContext(options);
    const config: Config = { ...testConfig, chatgptProfile: profile };
    const launch: ChatGptContextLauncher = async () => context;
    const browser = new ChatGptBrowser(config, logger, launch, fakeLock());
    await browser.start();
    gotoUrls.length = 0; // clear the navigation `start()` itself performs
    return { browser, gotoUrls, locatorCalls, composerActions, chosen, routes, sendTimeouts };
  }

  test("open() with no argument targets a fresh thread", async () => {
    const fixture = await askHarness({ requestBody: () => ({}) });
    await fixture.browser.open();
    expect(fixture.gotoUrls).toEqual(["https://chatgpt.com/"]);
  });

  test("open(id) targets that conversation", async () => {
    const fixture = await askHarness({ requestBody: () => ({}) });
    await fixture.browser.open("abc-123");
    expect(fixture.gotoUrls).toEqual(["https://chatgpt.com/c/abc-123"]);
  });

  test("a navigation that does not land on the requested id fails, and the composer is never driven", async () => {
    // Models the measured bogus-id behaviour: the app renders the requested URL and only redirects to
    // `/` once its own fetch for the conversation resolves and finds nothing.
    const fixture = await askHarness({ requestBody: () => ({}), landedUrl: () => "https://chatgpt.com/" });
    await expect(fixture.browser.open("bogus-id")).rejects.toThrow(/did not land on conversation bogus-id/);
    // No composer or tools-menu selector was ever queried: the guard fails before `ask` is reachable.
    expect(fixture.locatorCalls).toEqual([]);
    expect(fixture.composerActions).toEqual([]);
  });

  test("a turn landing in a thread other than the one requested is an error, not an answer", async () => {
    const fixture = await askHarness({
      requestBody: () => ({
        conversation_id: "actual-conversation",
        messages: [{ content: { parts: ["hi"] }, metadata: { system_hints: ["search"] } }],
      }),
    });
    // The URL guard passes, because this fake's default `landedUrl` matches whatever was requested; the
    // mismatch is caught one layer up, by what the turn itself actually carried.
    await fixture.browser.open("wanted-conversation");
    await expect(fixture.browser.ask("hi", { search: true, conversation: "wanted-conversation" })).rejects.toThrow(
      "ChatGPT sent this turn to conversation actual-conversation, not the requested wanted-conversation.",
    );
  });

  test("ask reports the conversation the turn actually landed in", async () => {
    const fixture = await askHarness({
      requestBody: () => ({
        conversation_id: "landed-conversation",
        messages: [{ content: { parts: ["hi"] }, metadata: { system_hints: ["search"] } }],
      }),
    });
    await fixture.browser.open("landed-conversation");
    const turn = await fixture.browser.ask("hi", { search: true, conversation: "landed-conversation" });
    expect(turn.conversation).toBe("landed-conversation");
  });

  test("a turn whose request the page cancels after [DONE] still returns the whole stream", async () => {
    const body = 'event: delta\ndata: {"v":"mini-edith ok"}\n\ndata: [DONE]\n\n';
    const fixture = await askHarness({
      requestBody: (composed) => ({ messages: [{ content: { parts: [composed] } }] }),
      responseBody: () => body,
      canceledStream: true,
    });
    const turn = await fixture.browser.ask("hi", { search: false });
    expect(turn.raw).toBe(body);
  });

  /**
   * The regression this file exists for: Playwright's US layout closure aliases "\n" onto Enter, so a
   * multiline prompt used to press Enter mid-text and submit each line as its own message. A paste presses
   * no key.
   */
  test("a multiline prompt is sent as one message, with no key pressed for its line breaks", async () => {
    const prompt = "first line\nsecond line\n\nfourth after a blank";
    const fixture = await askHarness({
      requestBody: (composed) => ({
        messages: [{ content: { parts: [composed] }, metadata: { system_hints: ["search"] } }],
      }),
    });
    const turn = await fixture.browser.ask(prompt, { search: true });
    // Ground truth: the body ChatGPT would have received carries every line of the prompt.
    expect(turn.prompt).toBe(prompt);
    // Exactly one send, through the button, and it is the last action: no Enter is pressed at all.
    expect(fixture.composerActions.filter((action) => action === "click:send")).toEqual(["click:send"]);
    expect(fixture.composerActions).not.toContain("key:Enter");
    expect(fixture.composerActions.at(-1)).toBe("click:send");
    expect(fixture.composerActions.filter((action) => action.startsWith("paste:"))).toEqual([`paste:${prompt}`]);
  });

  test("a CRLF prompt breaks once per line, not twice", async () => {
    const fixture = await askHarness({
      requestBody: (composed) => ({
        messages: [{ content: { parts: [composed] }, metadata: { system_hints: ["search"] } }],
      }),
    });
    const turn = await fixture.browser.ask("windows\r\nlines\rtoo", { search: true });
    expect(turn.prompt).toBe("windows\nlines\ntoo");
  });

  test("a single-line prompt sends with one send-button click", async () => {
    const fixture = await askHarness({
      requestBody: (composed) => ({ messages: [{ content: { parts: [composed] } }] }),
    });
    // Search off, so the tools-menu clicks stay out of the recorded actions and this is the whole sequence.
    await fixture.browser.ask("one line", { search: false });
    expect(fixture.composerActions).toEqual([
      // The clear is its own focused step, ahead of any pill; the click refocuses to enter the prompt.
      "focus",
      "key:ControlOrMeta+A",
      "key:Backspace",
      "click",
      "paste:one line",
      "click:send",
    ]);
  });

  /** The outgoing body recorded on Nov 14 2026, carrying `alpha.md` and `beta.csv` as the library named them. */
  const attachmentsRequest = JSON.parse(
    readFileSync(join(import.meta.dir, "../fixtures/chatgpt-attachments-request.json"), "utf8"),
  ) as { messages: [{ content: { parts: string[] }; metadata: { attachments: { name: string }[] } }] };

  /** The recorded body with the composed prompt and only the attachments the composer held when it sent. */
  function attachedBody(composed: string, attached: readonly string[]): Record<string, unknown> {
    const body = structuredClone(attachmentsRequest);
    body.messages[0].content.parts = [composed];
    body.messages[0].metadata.attachments = body.messages[0].metadata.attachments.filter((attachment) =>
      attached.includes(attachment.name),
    );
    return body;
  }

  const alpha = {
    name: "alpha.md",
    mimeType: "text/markdown",
    data: Buffer.from("Project codename: BLUE-HERON.").toString("base64"),
  };
  const beta = {
    name: "beta.csv",
    mimeType: "text/csv",
    data: Buffer.from("codename,year\nBLUE-HERON,2031").toString("base64"),
  };

  test("uploads each file through the composer's chooser before typing, and reports the caller's names", async () => {
    const fixture = await askHarness({ requestBody: attachedBody, upload: { numbered: true } });
    const turn = await fixture.browser.ask("codename and year?", { search: false, files: [alpha, beta] });

    expect(turn.files).toEqual(["alpha.md", "beta.csv"]);
    expect(fixture.chosen).toEqual([
      { name: "alpha.md", mimeType: "text/markdown", text: "Project codename: BLUE-HERON." },
      { name: "beta.csv", mimeType: "text/csv", text: "codename,year\nBLUE-HERON,2031" },
    ]);
    expect(fixture.composerActions).toEqual([
      "focus",
      "key:ControlOrMeta+A",
      "key:Backspace",
      "click:role:Add files and more",
      "click:text:Add photos & files@0",
      "files:alpha.md,beta.csv",
      "click",
      "paste:codename and year?",
      "click:send",
    ]);
    expect(fixture.routes).toEqual(["fetch:*/backend-api/files/process_upload_stream*", "detach"]);
  });

  test("a file the conversation request does not carry fails the turn with its name", async () => {
    const fixture = await askHarness({
      requestBody: (composed, attached) => attachedBody(composed, attached.slice(0, 1)),
      upload: { numbered: true },
    });

    await expect(fixture.browser.ask("codename?", { search: false, files: [alpha, beta] })).rejects.toThrow(
      "file beta.csv was not attached",
    );
  });

  test("an upload step ChatGPT refuses fails the turn before anything is typed", async () => {
    const fixture = await askHarness({ requestBody: attachedBody, upload: { registerStatus: 413 } });

    await expect(fixture.browser.ask("codename?", { search: false, files: [alpha] })).rejects.toThrow(
      "ChatGPT refused the upload: POST /backend-api/files answered 413",
    );
    expect(fixture.composerActions.some((action) => action.startsWith("paste:"))).toBe(false);
  });

  test("a selection the composer never starts uploading fails rather than sending without it", async () => {
    const fixture = await askHarness({ requestBody: attachedBody, upload: { startsNothing: true } });

    await expect(fixture.browser.ask("codename?", { search: false, files: [alpha], timeoutMs: 50 })).rejects.toThrow(
      "ChatGPT finished uploading 0 of 1 files before the timeout. Nothing was sent, and the composer was cleared.",
    );
    expect(fixture.composerActions).not.toContain("click:send");
  });

  test("tiles an interrupted turn left behind are removed before the prompt is sent", async () => {
    const records: LogRecord[] = [];
    const fixture = await askHarness(
      {
        requestBody: (composed, attached) => ({
          messages: [{ content: { parts: [composed] }, metadata: { attachments: attached.map((name) => ({ name })) } }],
        }),
        upload: { leftoverTiles: ["stale.txt"] },
      },
      { log: (record) => records.push(record) },
    );
    const turn = await fixture.browser.ask("plain", { search: false });

    expect(turn.files).toEqual([]);
    expect(fixture.composerActions).toContain("click:remove:stale.txt");
    expect(records.some((record) => record.message === "chatgpt.attach discarded")).toBe(true);
  });

  /**
   * Measured on Nov 11 2026: a prompt containing `@name |` left ChatGPT's mention suggestion holding
   * Enter, and the turn waited out its whole timeout with the prompt still in the composer. Here the send
   * button is also unmatched, so only the Escape fallback can submit.
   */
  test("a mention suggestion holding Enter is released with Escape, and the turn is answered", async () => {
    const records: LogRecord[] = [];
    const prompt = "with entries | alpha | beta | @name |. Reply with the word pong.";
    const fixture = await askHarness(
      {
        requestBody: (composed) => ({ messages: [{ content: { parts: [composed] } }] }),
        submit: { sendButton: "missing", mentionHoldsEnter: true },
      },
      { log: (record) => records.push(record) },
    );
    const turn = await fixture.browser.ask(prompt, { search: false });
    expect(turn.prompt).toBe(prompt);
    expect(fixture.composerActions.slice(fixture.composerActions.indexOf(`paste:${prompt}`) + 1)).toEqual([
      "click:send",
      "key:Escape",
      "focus",
      "key:Enter",
    ]);
    const submits = records.filter((record) => record.message.startsWith("chatgpt.submit "));
    expect(submits.map((record) => [record.level, record.message, record.fields?.method])).toEqual([
      ["info", "chatgpt.submit composer", undefined],
      ["warn", "chatgpt.submit not accepted", "send-button"],
      ["info", "chatgpt.submit accepted", "escape-enter"],
    ]);
    expect(submits[1]?.fields?.failure).toBe("locator.click: Timeout 3000ms exceeded.");
    expect(submits[2]?.fields?.evidence).toBe("request");
  });

  test("a prompt ChatGPT never accepts fails at once with that reason, not the turn's timeout", async () => {
    const records: LogRecord[] = [];
    const fixture = await askHarness(
      {
        requestBody: (composed) => ({ messages: [{ content: { parts: [composed] } }] }),
        submit: { refuses: true },
      },
      { log: (record) => records.push(record) },
    );
    await expect(fixture.browser.ask("never sent", { search: false })).rejects.toThrow(submitRefusedMessage);
    // Every method was tried exactly once, in order, and nothing after them.
    const afterTyping = fixture.composerActions.slice(fixture.composerActions.indexOf("paste:never sent") + 1);
    expect(afterTyping).toEqual([
      "click:send",
      "key:Escape",
      "focus",
      "key:Enter",
      "click:send",
      "focus",
      "key:ControlOrMeta+Enter",
    ]);
    expect(records.filter((record) => record.message === "chatgpt.submit not accepted")).toHaveLength(
      submitMethods.length,
    );
    expect(records.some((record) => record.level === "error" && record.message === "chatgpt.submit refused")).toBe(
      true,
    );
  });

  test("a submit the composer accepts is never repeated", async () => {
    const fixture = await askHarness({
      requestBody: (composed) => ({ messages: [{ content: { parts: [composed] } }] }),
      submit: { mentionHoldsEnter: true },
    });
    await fixture.browser.ask("sent @once", { search: false });
    const afterTyping = fixture.composerActions.slice(fixture.composerActions.indexOf("paste:sent @once") + 1);
    expect(afterTyping).toEqual(["click:send"]);
  });

  /**
   * Measured against the live site, and only visible because the echo guard exists: the composer keeps an
   * unsent draft across restarts, so a turn interrupted mid-typing had its remains prefixed to the next
   * prompt and ChatGPT was asked both questions at once.
   */
  test("a stale draft left in the composer is cleared, not prefixed to the prompt", async () => {
    const fixture = await askHarness({
      draft: "leftover from an interrupted turn",
      requestBody: (composed) => ({ messages: [{ content: { parts: [composed] } }] }),
    });
    const turn = await fixture.browser.ask("the real question", { search: false });
    expect(turn.prompt).toBe("the real question");
  });

  /**
   * Ordering, not just presence. Clearing after the tools menu ran deleted the `@Web search` mention it
   * had just inserted, and the turn came back uncited: measured against the live site, where it failed the
   * search-hint guard. The clear has to precede the pill.
   */
  test("the draft is cleared before the web-search pill is applied, never after", async () => {
    const fixture = await askHarness({
      draft: "leftover",
      requestBody: (composed) => ({
        messages: [{ content: { parts: [composed] }, metadata: { system_hints: ["search"] } }],
      }),
    });
    await fixture.browser.ask("cited question", { search: true });
    const clear = fixture.composerActions.indexOf("key:Backspace");
    const pill = fixture.composerActions.indexOf("click:text:Web search@0");
    expect(clear).toBeGreaterThanOrEqual(0);
    expect(pill).toBeGreaterThanOrEqual(0);
    expect(clear).toBeLessThan(pill);
  });

  /** Line breaks, blank lines, Markdown, a code fence, accented letters, emoji, and lines a shortcut could take. */
  const mixedPrompt = [
    "# Été\n\n- première\n- deuxième\n\n\n1. first",
    "```ts\nconst a = `x`;\n\tif (a) {\n    b();\n```",
    "Déjà vu, señor: crème brûlée, Übergröße 👩‍👩‍👧‍👦 🇫🇷",
    "/slash line\n@mention line\n> quote **bold** https://example.com/a_b?q=1",
  ].join("\n");
  const echo = (composed: string): Record<string, unknown> => ({ messages: [{ content: { parts: [composed] } }] });

  /** A turn with the time, a scripted composer, and the failure it ends in. */
  async function refusedTurn(
    prompt: string,
    options: Omit<Parameters<typeof fakeAskContext>[0], "requestBody">,
    turn: { timeoutMs?: number; files?: (typeof alpha)[] } = {},
  ): Promise<AskFixture & { failure: MiniEdithError }> {
    const fixture = await askHarness({ requestBody: attachedBody, ...options });
    const failure = await fixture.browser.ask(prompt, { search: false, ...turn }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MiniEdithError);
    return { ...fixture, failure: failure as MiniEdithError };
  }

  test("a mixed prompt of 50,000 characters arrives whole, in a new thread and in a follow-up", async () => {
    const prompt = `${`${mixedPrompt}\n`.repeat(250).slice(0, 45_000)}\n${"x".repeat(5_000)}\n@last`;
    for (const conversation of [undefined, "thread-1"]) {
      const fixture = await askHarness({
        requestBody: (composed) => ({ ...echo(composed), ...(conversation && { conversation_id: conversation }) }),
      });
      await fixture.browser.open(conversation);
      const turn = await fixture.browser.ask(prompt, { search: false, conversation });
      expect(turn.prompt).toBe(prompt);
      expect(fixture.composerActions.filter((action) => action === "click:send")).toHaveLength(1);
    }
  });

  test("a prompt of nothing but wide characters never reaches the length at which a paste can become a file", async () => {
    // Each emoji is two UTF-16 units, the most a character takes; one at an odd offset, so a cut by units splits it.
    const prompt = `a${"\u{1F600}".repeat(9_000)}`;
    const fixture = await askHarness({ requestBody: attachedBody });
    const turn = await fixture.browser.ask(prompt, { search: false });
    expect(turn.prompt).toBe(prompt);
    expect(turn.files).toEqual([]);
    const pieces = fixture.composerActions.filter((action) => action.startsWith("paste")).map((a) => a.slice(6));
    expect(pieces.join("")).toBe(prompt);
    expect(pieces.every((piece) => piece.isWellFormed())).toBe(true);
  });

  test("a composer that keeps only part of the prompt is cleared, and nothing is sent", async () => {
    const records: LogRecord[] = [];
    // 198 characters short, and ending in words the prompt also holds earlier, which the check of the
    // outgoing request cannot see as a loss.
    const refrain = "Answer every question above in plain words and name the source of each answer, please. ";
    const prompt = `${refrain}\n${"0123456789 ".repeat(400)}\n${refrain.repeat(4)}`;
    const kept = prompt.length - 198;
    const fixture = await askHarness(
      { requestBody: echo, keeps: (text) => text.slice(0, kept) },
      { log: (record) => records.push(record) },
    );
    const failure = await fixture.browser.ask(prompt, { search: false }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(MiniEdithError);
    expect((failure as MiniEdithError).code).toBe("UPSTREAM_ERROR");
    expect((failure as Error).message).toContain(
      `it held ${kept} characters where the prompt has ${prompt.length}, and they first differ on line 3. ` +
        "Nothing was sent, and the composer was cleared.",
    );
    expect(fixture.composerActions).not.toContain("click:send");
    expect(fixture.composerActions).not.toContain("key:Enter");
    expect(fixture.composerActions.slice(-3)).toEqual(["focus", "key:ControlOrMeta+A", "key:Backspace"]);
    // Counts only: a prompt never reaches the log.
    expect(records.find((record) => record.message === "chatgpt.submit withheld")?.fields).toEqual({
      reason: `ChatGPT's composer did not take the prompt as given: it held ${kept} characters where the prompt has ${prompt.length}, and they first differ on line 3`,
    });
  });

  const cleared = "Nothing was sent, and the composer was cleared.";
  const refusals: [string, string, Parameters<typeof refusedTurn>[1], Parameters<typeof refusedTurn>[2], string[]][] = [
    [
      "its text cannot be read back",
      "hi",
      { unreadable: true },
      {},
      ["its text could not be read back. Nothing was sent"],
    ],
    [
      "it cannot be cleared afterwards",
      "hello",
      { keeps: (text) => text.slice(0, 2), clearFails: (round) => round > 0 },
      {},
      ["held 2 characters where the prompt has 5", "Nothing was sent, but the composer could not be cleared."],
    ],
    [
      "it holds a file the prompt has not",
      "hi",
      { upload: { strayTile: "old.txt" } },
      {},
      ["1 files where the prompt has 0", cleared],
    ],
    ["the turn's time has passed", "hi", {}, { timeoutMs: 0 }, ["The turn's timeout passed", cleared, "--timeout"]],
  ];
  for (const [name, prompt, options, turn, message] of refusals) {
    test(`nothing is sent when ${name}`, async () => {
      const { failure, composerActions } = await refusedTurn(prompt, options, turn);
      for (const part of message) expect(failure.message).toContain(part);
      expect(composerActions).not.toContain("click:send");
      expect(composerActions).not.toContain("key:Enter");
    });
  }

  test("a refused prompt also takes its files out of the composer", async () => {
    const { failure, composerActions } = await refusedTurn(
      "codename?",
      { keeps: (text) => text.slice(0, 5) },
      { files: [alpha] },
    );
    expect(failure.message).toContain(cleared);
    expect(composerActions).toContain("click:remove:alpha.md");
    expect(composerActions).not.toContain("click:send");
  });

  /** Said once a submit was attempted: the page may act on it after mini-edith's last look. */
  const unsure = "The prompt may have been sent; look for it with `mini-edith chatgpt list` before sending it again.";

  test("a prompt an attempt changed is not tried again", async () => {
    // Enter picked an entry from the mention list, and the retry used to send what that left.
    const { failure, composerActions } = await refusedTurn("ask @name", {
      submit: { sendButton: "missing", enterPicks: "@Canvas" },
    });
    expect(failure.message).toContain("they first differ on line 1. The composer was cleared. ");
    expect(failure.message).toEndWith(unsure);
    expect(failure.message).not.toContain("Nothing was sent");
    expect(composerActions.filter((action) => action === "click:send")).toHaveLength(1);
    expect(composerActions).not.toContain("key:ControlOrMeta+Enter");
  });

  test("a pill an attempt left in the composer is not taken for an accepted prompt", async () => {
    const { failure, composerActions } = await refusedTurn("@name", {
      submit: { sendButton: "missing", enterPicks: "Canvas", enterPicksPill: true },
    });
    expect(failure.message).toContain("held 0 characters where the prompt has 5");
    expect(composerActions.filter((action) => action === "click:send")).toHaveLength(1);
  });

  test("a prompt that starts with the image pill's words is not reported lost", async () => {
    const prompt = `@Create image tags in HTML: ${"explain each attribute, ".repeat(9)}please`;
    const fixture = await askHarness({ requestBody: echo });
    expect((await fixture.browser.ask(prompt, { search: false })).prompt).toBe(prompt);
  });

  test("a send button that takes the rest of the turn's time is not followed by another attempt", async () => {
    const { failure, composerActions, sendTimeouts } = await refusedTurn(
      "hi",
      { submit: { sendButton: "waits" } },
      { timeoutMs: 300 },
    );
    expect(failure.message).toContain("The turn's timeout passed without a sign that ChatGPT took the prompt. ");
    expect(failure.message).toEndWith(unsure);
    expect(sendTimeouts).toHaveLength(1);
    expect(sendTimeouts[0]).toBeLessThanOrEqual(300);
    expect(composerActions).not.toContain("key:Enter");
  });

  test("a prompt taken after the wait for it ended is neither sent again nor reported unsent", async () => {
    const fixture = await askHarness({ requestBody: echo, submit: { acceptsLate: true } });
    const turn = await fixture.browser.ask("only once", { search: false });
    expect(turn.prompt).toBe("only once");
    expect(fixture.composerActions.at(-1)).toBe("click:send");
  });

  test("a draft one select-all does not remove is cleared again before the prompt is entered", async () => {
    const fixture = await askHarness({
      draft: "```\ncode\n```",
      clearFails: (round) => round === 0,
      requestBody: echo,
    });
    const turn = await fixture.browser.ask("the real question", { search: false });
    expect(turn.prompt).toBe("the real question");
  });

  const leftovers: [string, Parameters<typeof refusedTurn>[1]][] = [
    ["draft", { draft: "leftover ", clearFails: () => true }],
    ["file", { upload: { leftoverTiles: ["stale.txt"], stuckTiles: true } }],
  ];
  for (const [name, options] of leftovers) {
    test(`an old ${name} that cannot be removed refuses the prompt before it is entered`, async () => {
      const { failure, composerActions } = await refusedTurn("the real question", options);
      expect(failure.message).toContain("still holds an earlier draft or file that could not be removed");
      expect(composerActions.filter((action) => /^paste|^click:send/.test(action))).toEqual([]);
    });
  }

  const body = (text: string, hints: string[] = [], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    messages: [{ content: { parts: [text] }, metadata: { system_hints: hints } }],
    ...extra,
  });
  const afterSending: [string, Parameters<typeof fakeAskContext>[0], AskOptions, string][] = [
    ["no attempt is taken", { requestBody: echo, submit: { refuses: true } }, { search: false }, submitRefusedMessage],
    [
      "the window closes",
      { requestBody: echo, submit: { refuses: true, windowCloses: true } },
      { search: false },
      "Target page has been closed.",
    ],
    [
      "no answer comes",
      { requestBody: echo, submit: { neverAnswers: true } },
      { search: false, timeoutMs: 50 },
      "ChatGPT did not answer within 0s.",
    ],
    ["the search hint is missing", { requestBody: echo }, { search: true }, "check the Web search control."],
    ["the prompt was cut", { requestBody: (text) => body(text.slice(0, 5)) }, { search: false }, "wrong question: "],
    [
      "it went to another conversation",
      { requestBody: (text) => body(text, [], { conversation_id: "other" }) },
      { search: false, conversation: "wanted" },
      "to conversation other, not the requested wanted.",
    ],
    [
      "a file is missing",
      { requestBody: (text) => body(text) },
      { search: false, files: [alpha] },
      "file alpha.md was not attached.",
    ],
  ];
  for (const [name, options, turn, reason] of afterSending) {
    test(`an error after the click says that the prompt may have been sent, when ${name}`, async () => {
      const fixture = await askHarness(options);
      const failure = await fixture.browser.ask("a longer question", turn).catch((error: unknown) => error);
      expect((failure as Error).message).toContain(reason);
      expect((failure as Error).message).toEndWith(unsure);
      expect((failure as Error).message).not.toMatch(/rerun/i);
    });
  }

  test("a turn that fails before the click, after one that failed later, is not said to be sent", async () => {
    const fixture = await askHarness({ requestBody: echo, submit: { refuses: true }, upload: { registerStatus: 413 } });
    await expect(fixture.browser.ask("first", { search: false })).rejects.toThrow(unsure);
    const failure = await fixture.browser
      .ask("second", { search: false, files: [alpha] })
      .catch((error: unknown) => error);
    expect((failure as Error).message).toContain("ChatGPT refused the upload");
    expect((failure as Error).message).not.toContain("may have been sent");
  });

  test("a prompt that arrived only in part is an error, not an answer", async () => {
    // Models the fragmentation directly: only the first line reaches the body.
    const fixture = await askHarness({
      requestBody: (composed) => ({
        messages: [{ content: { parts: [composed.split("\n")[0]] }, metadata: { system_hints: ["search"] } }],
      }),
    });
    await expect(fixture.browser.ask("first line\nsecond line", { search: true })).rejects.toThrow(
      /received only part of the prompt/,
    );
  });
});

describe("chatgpt pill prefix", () => {
  test("strips the web-search pill ChatGPT serializes into the prompt", () => {
    expect(stripPillPrefix("@Web search what is Bun", [{ startIndex: 0, endIndex: 11 }])).toBe("what is Bun");
  });

  test("applies offsets in descending order so earlier ranges stay valid", () => {
    expect(
      stripPillPrefix("@A middle @B tail", [
        { startIndex: 0, endIndex: 2 },
        { startIndex: 10, endIndex: 12 },
      ]),
    ).toBe("middle  tail");
  });

  test("keeps the text when no offsets are supplied", () => {
    expect(stripPillPrefix("plain prompt", [])).toBe("plain prompt");
  });

  test("ignores an offset missing either bound", () => {
    expect(stripPillPrefix("keep me", [{ startIndex: 0 }])).toBe("keep me");
  });

  /**
   * The Create image pill was measured serializing `custom_symbol_offsets: null`, unlike the Web search
   * pill, so the offsets-driven strip alone returns `@Create image a red crane` unchanged.
   */
  test("strips the create-image pill when no offsets are supplied", () => {
    expect(stripPillPrefix("@Create image a red crane", [], true)).toBe("a red crane");
  });

  test("matches the pill literally, so a prompt that merely starts alike is untouched", () => {
    expect(stripPillPrefix("@Create images of x", [], true)).toBe("@Create images of x");
    expect(stripPillPrefix("@Create image", [], true)).toBe("@Create image");
  });

  test("pins the literal list, because a renamed pill fails silently rather than loudly", () => {
    expect(pillPrefixes).toEqual(["@Create image "]);
  });

  test("does not apply the literal fallback when offsets did the work", () => {
    // Offsets are authoritative when present; running the literal strip as well would cut real text
    // out of a prompt whose pill the offsets had already removed.
    expect(stripPillPrefix("@Web search @Create image a crane", [{ startIndex: 0, endIndex: 11 }], true)).toBe(
      "@Create image a crane",
    );
  });
});

describe("chatgpt composer text", () => {
  /** The nodes `readComposerText` reads, shaped as the ProseMirror composer measured on Dec 26 2026 draws them. */
  const text = (value: string): Node => ({ nodeType: 3, nodeValue: value, childNodes: [] }) as unknown as Node;
  const element = (name: string, children: Node[] = [], options: { fixed?: boolean; className?: string } = {}): Node =>
    ({
      nodeType: 1,
      nodeName: name,
      childNodes: children,
      getAttribute: (attribute: string) => (attribute === "contenteditable" && options.fixed ? "false" : null),
      classList: { contains: (value: string) => value === options.className },
    }) as unknown as Node;
  const blank = element("P", [element("BR", [], { className: "ProseMirror-trailingBreak" })]);

  test("reads one line per paragraph and a blank line per empty one", () => {
    const composer = element("DIV", [element("P", [text("a")]), blank, blank, element("P", [text("b")])]);
    expect(readComposerText(composer)).toBe("a\n\n\nb");
    expect(readComposerText(element("DIV", [blank]))).toBe("");
  });

  test("leaves out a tool's pill and a link's icon, and keeps a break inside a paragraph", () => {
    const pill = element("SPAN", [text("Web search")], { fixed: true });
    const link = element("SPAN", [element("SPAN", [text("icon")], { fixed: true }), text("https://example.com")]);
    const composer = element("DIV", [element("P", [pill, text(" see "), link, element("BR"), text("end")])]);
    expect(readComposerText(composer)).toBe(" see https://example.com\nend");
    expect(composerMismatch("see https://example.com\r\nend", readComposerText(composer))).toBeUndefined();
  });

  test("accepts only what the editor changes itself", () => {
    expect(composerMismatch("a\r\n\r\nb  c", "a\n\nb\u00a0 c")).toBeUndefined();
    expect(composerMismatch("a\n\nb", "a\nb")).toMatch(/held 3 characters where the prompt has 4.*line 2/);
    expect(composerMismatch("a\nb", "a\nb\nc")).toMatch(/line 3/);
    expect(composerMismatch("thé", "the")).toMatch(/line 1/);
    expect(composerMismatch("- one", "one")).toMatch(/line 1/);
    expect(composerMismatch("```\nx\n```", "```\nx\n")).toMatch(/line 3/);
  });
});

describe("chatgpt prompt lines", () => {
  test("splits on newlines", () => {
    expect(splitPromptLines("a\nb\nc")).toEqual(["a", "b", "c"]);
  });

  test("treats CRLF and a lone CR as one break each", () => {
    expect(splitPromptLines("a\r\nb\rc")).toEqual(["a", "b", "c"]);
  });

  test("keeps a blank line as an empty segment, so its line break survives", () => {
    expect(splitPromptLines("a\n\nb")).toEqual(["a", "", "b"]);
  });

  test("a prompt with no newline is one segment", () => {
    expect(splitPromptLines("just this")).toEqual(["just this"]);
  });

  test("a prompt that arrived whole reports no loss", () => {
    expect(promptLoss("alpha\r\nbeta", "alpha\nbeta")).toBeUndefined();
  });

  test("a blank line carries no content, so dropping it is not loss", () => {
    expect(promptLoss("alpha\n\nbeta", "alpha\nbeta")).toBeUndefined();
  });

  const losses: [string, string, string, string][] = [
    ["everything after the first newline", "alpha\nbeta\ngamma", "alpha", "first 5 of its 14"],
    ["a middle, though the tail arrived", "alpha\nbeta gamma delta\nepsilon", "alpha\nepsilon", "arrived in order"],
    ["the last letter of a long prompt", `${"word ".repeat(500)}end`, `${"word ".repeat(500)}en`, "2002 of its 2003"],
    ["a tail without one ASCII letter", "Voilà\nçà é", "Voilà", "first 5 of its 8"],
    ["a sentence the prompt also holds earlier", "once more. once more.", "once more.", "first 8 of its 16"],
  ];
  for (const [name, requested, recorded, message] of losses) {
    test(`reports the loss of ${name}`, () => expect(promptLoss(requested, recorded)).toContain(message));
  }

  const rewrites: [string, string, string][] = [
    [
      "text after a linked URL",
      "Summarize https://example.com/a_b in French",
      "Summarize [https://example.com/a_b](https://example.com/a_b) in French",
    ],
    [
      "text after a Markdown link",
      "See [docs](https://a.com) now",
      "See \\[docs\\]([https://a.com](https://a.com)) now",
    ],
    ["letters written with combining marks", "Crème brûlée".normalize("NFD"), "Crème brûlée"],
  ];
  for (const [name, requested, recorded] of rewrites) {
    test(`does not report ${name} as loss`, () => expect(promptLoss(requested, recorded)).toBeUndefined());
  }

  /**
   * Measured against the live site. `- second bullet` came back as `\- second bullet` inside a list the
   * composer auto-formatted, a blank line appeared above that list, and the numbered marker doubled. The
   * prompt arrived whole, so none of it may read as loss.
   */
  test("the composer's markdown rewrites are not loss", () => {
    const requested = "Reply with only the word OK.\n- first bullet\n- second bullet\n\n1. first item\n2. second item";
    const recorded =
      "Reply with only the word OK.\n\n- first bullet\n- \\- second bullet\n\n1. first item\n2. 2\\. second item";
    expect(promptLoss(requested, recorded)).toBeUndefined();
  });

  /**
   * Also measured against the live site, and a false positive that would reject a delivered prompt:
   * the composer auto-links a bare URL, so the address appears twice and no per-line substring of the
   * original survives.
   */
  test("an auto-linked URL is not loss", () => {
    const requested = "- GET https://api.example.com/items/{id} returns v2.1.0.\nGive direct URLs.";
    const recorded =
      "- GET [https://api.example.com/items/{id}](https://api.example.com/items/{id}) returns v2.1.0.\nGive direct URLs.";
    expect(promptLoss(requested, recorded)).toBeUndefined();
  });
});

/** One `fetch` the page-side callback saw, flattened so a test can assert on the whole exchange. */
interface ApiCall {
  path: string;
  method: string;
  authorization?: string;
  contentType?: string;
  body?: string;
}

/**
 * A context whose `evaluate` actually runs the callback it is handed, against a stubbed `globalThis.fetch`.
 *
 * Recording the argument alone would pin the paths and leave the bearer-token dance — the only reason
 * these calls run in the page at all — untested. The callback references `fetch` unqualified, so swapping
 * the global for the duration of the call exercises the token read, the conditional `Content-Type`, and
 * both throws for real.
 */
function fakeApiContext(options: {
  accessToken?: string;
  respond?: (path: string) => { ok: boolean; status: number; body: unknown };
}): { context: BrowserContext; calls: ApiCall[] } {
  const calls: ApiCall[] = [];
  const respond = options.respond ?? ((path: string) => ({ ok: true, status: 200, body: { path } }));

  const stub = async (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    if (input === "/api/auth/session") {
      return { ok: true, status: 200, json: async () => ({ accessToken: options.accessToken }) };
    }
    const headers = init?.headers ?? {};
    calls.push({
      path: input,
      method: init?.method ?? "GET",
      authorization: headers.Authorization,
      contentType: headers["Content-Type"],
      body: init?.body,
    });
    const { ok, status, body } = respond(input);
    return { ok, status, json: async () => body };
  };

  const page = {
    goto: async () => null,
    url: () => "https://chatgpt.com/",
    waitForLoadState: async () => undefined,
    waitForTimeout: async () => undefined,
    locator: () => {
      const composerLocator = { first: () => ({ waitFor: async () => undefined }) };
      return { ...composerLocator, filter: () => composerLocator };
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
    on: () => undefined,
    off: () => undefined,
  } as unknown as BrowserContext;

  return { context, calls };
}

describe("chatgpt browser api reads", () => {
  let profile: string;

  beforeEach(async () => {
    profile = await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-api-"));
  });

  afterEach(async () => {
    await rm(profile, { recursive: true, force: true });
  });

  async function apiHarness(
    options: Parameters<typeof fakeApiContext>[0],
  ): Promise<{ browser: ChatGptBrowser; calls: ApiCall[] }> {
    const { context, calls } = fakeApiContext(options);
    const config: Config = { ...testConfig, chatgptProfile: profile };
    const launch: ChatGptContextLauncher = async () => context;
    const browser = new ChatGptBrowser(config, undefined, launch, fakeLock());
    await browser.start();
    return { browser, calls };
  }

  test("listConversations asks for the newest page and returns the parsed body", async () => {
    const items = { items: [{ id: "abc" }] };
    const fixture = await apiHarness({
      accessToken: "token-1",
      respond: () => ({ ok: true, status: 200, body: items }),
    });
    await expect(fixture.browser.listConversations(5, 10)).resolves.toEqual(items);
    expect(fixture.calls).toEqual([
      {
        path: "/backend-api/conversations?offset=10&limit=5&order=updated",
        method: "GET",
        authorization: "Bearer token-1",
        contentType: undefined,
        body: undefined,
      },
    ]);
  });

  test("fetchConversation reads one conversation, and sends no Content-Type without a body", async () => {
    const detail = { conversation_id: "abc", mapping: {} };
    const fixture = await apiHarness({
      accessToken: "token-2",
      respond: () => ({ ok: true, status: 200, body: detail }),
    });
    await expect(fixture.browser.fetchConversation("abc")).resolves.toEqual(detail);
    // A GET carrying `Content-Type: application/json` with no body is the mistake a single shared
    // `apiFetch` makes easily; this is what keeps the header conditional on the body.
    expect(fixture.calls[0]?.contentType).toBeUndefined();
  });

  test("archive still PATCHes through the same helper, with a JSON body", async () => {
    const fixture = await apiHarness({ accessToken: "token-3" });
    await expect(fixture.browser.archive("abc")).resolves.toBe(true);
    expect(fixture.calls).toEqual([
      {
        path: "/backend-api/conversation/abc",
        method: "PATCH",
        authorization: "Bearer token-3",
        contentType: "application/json",
        body: JSON.stringify({ is_archived: true }),
      },
    ]);
  });

  test("a refused read throws with the status, while a refused archive only reports false", async () => {
    const fixture = await apiHarness({
      accessToken: "token-4",
      respond: () => ({ ok: false, status: 404, body: {} }),
    });
    await expect(fixture.browser.fetchConversation("gone")).rejects.toThrow(
      /ChatGPT answered 404 for \/backend-api\/conversation\/gone/,
    );
    // The archive's caller already holds an answer, so the same failure stays non-fatal there.
    await expect(fixture.browser.archive("gone")).resolves.toBe(false);
  });

  test("a page holding no access token fails before any backend call is made", async () => {
    const fixture = await apiHarness({});
    await expect(fixture.browser.listConversations(5, 0)).rejects.toThrow(/holds no access token/);
    expect(fixture.calls).toEqual([]);
  });
});

/**
 * Importing a session is the one operation that writes the ChatGPT profile's cookie jar rather than
 * reading it, and decision 017 records why it exists. These pin the three properties that make the
 * write safe: it never navigates, it always closes so Chromium flushes the jar, and it reports the
 * names of what landed without ever handing back a value.
 */
describe("chatgpt session import", () => {
  let profile: string;

  beforeEach(async () => {
    profile = await mkdtemp(join(tmpdir(), "mini-edith-chatgpt-import-"));
  });

  afterEach(async () => {
    await rm(profile, { recursive: true, force: true });
  });

  interface ImportHarness {
    browser: ChatGptBrowser;
    jar: Array<{ name: string; value: string; domain?: string; path?: string }>;
    added: unknown[][];
    navigations: string[];
    closes: number;
    lock: string[];
    plainWindows: string[];
  }

  function importHarness(
    options: {
      refuseCookies?: boolean;
      existing?: Array<{ name: string; value: string; domain: string; path: string }>;
      clearance?: ClearanceOutcome | Error;
    } = {},
  ): ImportHarness {
    const jar: Array<{ name: string; value: string; domain?: string; path?: string }> = [...(options.existing ?? [])];
    const added: unknown[][] = [];
    const navigations: string[] = [];
    const lock: string[] = [];
    const closed = { count: 0 };
    const page = {
      goto: async (url: string) => {
        navigations.push(url);
        return null;
      },
    };
    const onClose: Array<() => void> = [];
    const context = {
      addCookies: async (cookies: unknown[]) => {
        if (options.refuseCookies) throw new Error("synthetic addCookies failure");
        added.push(cookies);
        for (const cookie of cookies as Array<{ name: string; value: string; domain: string; path: string }>) {
          jar.push(cookie);
        }
      },
      clearCookies: async (filter?: { name?: string; domain?: string; path?: string }) => {
        for (let index = jar.length - 1; index >= 0; index -= 1) {
          const cookie = jar[index];
          if (
            (filter?.name === undefined || cookie?.name === filter.name) &&
            (filter?.domain === undefined || cookie?.domain === filter.domain) &&
            (filter?.path === undefined || cookie?.path === filter.path)
          ) {
            jar.splice(index, 1);
          }
        }
      },
      cookies: async () => jar as Cookie[],
      once: (event: string, handler: () => void) => {
        if (event === "close") onClose.push(handler);
      },
      close: async () => {
        closed.count += 1;
        for (const handler of onClose.splice(0)) handler();
      },
      pages: () => [page],
      newPage: async () => page,
    } as unknown as BrowserContext;

    const config: Config = { ...testConfig, chatgptProfile: profile };
    const plainWindows: string[] = [];
    const clearance = async (request: ClearanceOptions): Promise<ClearanceOutcome> => {
      // Recorded with the lock and close state at that moment: the plain window must find the held
      // window closed, its jar flushed, and the profile still locked against another serve.
      plainWindows.push(`${request.profile} closes=${closed.count} lock=${lock.join(",")}`);
      if (options.clearance instanceof Error) throw options.clearance;
      return options.clearance ?? "cleared";
    };
    const browser = new ChatGptBrowser(config, undefined, async () => context, fakeLock(lock), clearance);
    return {
      browser,
      jar,
      added,
      navigations,
      lock,
      plainWindows,
      get closes() {
        return closed.count;
      },
    };
  }

  const importable = [
    {
      name: "__Secure-next-auth.session-token.0",
      value: "imported-session-material",
      domain: ".chatgpt.com",
      path: "/",
      expires: -1,
      httpOnly: true,
      secure: true,
      sameSite: "Lax" as const,
    },
    {
      name: "oai-did",
      value: "device-id",
      domain: ".chatgpt.com",
      path: "/",
      expires: -1,
      httpOnly: false,
      secure: true,
      sameSite: "Lax" as const,
    },
  ];

  test("writes the cookies without navigating, then closes so Chromium flushes the jar", async () => {
    const fixture = importHarness();

    await fixture.browser.importSession(importable);

    // No navigation at all: a page load before the cookies land spends the profile's anonymity on a
    // request that Cloudflare answers with an interstitial.
    expect(fixture.navigations).toEqual([]);
    expect(fixture.added).toEqual([importable]);
    // Chromium holds the jar in memory and writes it on a clean close, so an import that skipped this
    // would report success over a profile that kept nothing.
    expect(fixture.closes).toBe(1);
    expect(fixture.lock).toEqual(["acquire", "release"]);
  });

  test("reports the session cookie names that landed and never their values", async () => {
    const fixture = importHarness();

    const landed = await fixture.browser.importSession(importable);

    expect(landed).toEqual({ sessionCookies: ["__Secure-next-auth.session-token.0"], clearance: "cleared" });
    expect(JSON.stringify(landed)).not.toContain("imported-session-material");
  });

  test("releases the profile lock even when the cookies are refused", async () => {
    const fixture = importHarness({ refuseCookies: true });

    await expect(fixture.browser.importSession(importable)).rejects.toThrow("The profile was put back as it was");
    // A held lock would make the next `serve` refuse with a contention error nothing could clear.
    expect(fixture.lock).toEqual(["acquire", "release"]);
    expect(fixture.closes).toBe(1);
    expect(fixture.plainWindows).toEqual([]);
  });

  test("passes the Cloudflare check in a plain window after the import, under the same lock", async () => {
    // The fault this pins: a new import loaded once, then the clearance the held window earned for
    // itself blocked every later launch. A clearance a real browser earned first is accepted after.
    const fixture = importHarness();

    await fixture.browser.importSession(importable);

    expect(fixture.plainWindows).toEqual([`${profile} closes=1 lock=acquire`]);
    expect(fixture.lock).toEqual(["acquire", "release"]);
  });

  test("still reports an import whose plain window missed the check or failed to open", async () => {
    // The session landed either way, and the held window repeats the plain window when it is blocked.
    const missed = importHarness({ clearance: "timed-out" });
    expect((await missed.browser.importSession(importable)).clearance).toBe("timed-out");
    expect(missed.lock).toEqual(["acquire", "release"]);

    const failed = importHarness({ clearance: new Error("no such browser") });
    expect((await failed.browser.importSession(importable)).clearance).toBe("failed");
    expect(failed.lock).toEqual(["acquire", "release"]);
  });

  test("drops leftover Cloudflare cookies on ChatGPT's domains before writing", async () => {
    const fixture = importHarness({
      existing: [
        { name: "cf_clearance", value: "stale-playwright-clearance", domain: ".chatgpt.com", path: "/" },
        { name: "cf_chl_rc_ni", value: "1", domain: "chatgpt.com", path: "/" },
      ],
    });

    await fixture.browser.importSession(importable);

    expect(fixture.jar.map((cookie) => cookie.name).sort()).toEqual(["__Secure-next-auth.session-token.0", "oai-did"]);
    expect(JSON.stringify(fixture.jar)).not.toContain("stale-playwright-clearance");
  });
});

describe("chatgpt attachment checks", () => {
  const recorded: unknown = JSON.parse(
    readFileSync(join(import.meta.dir, "../fixtures/chatgpt-attachments-request.json"), "utf8"),
  );

  test("reads the attachment names from the recorded conversation request", () => {
    expect(sentAttachments(recorded)).toEqual(["alpha(5).md", "beta(5).csv"]);
    expect(sentAttachments({ messages: [{ content: { parts: ["hi"] } }] })).toEqual([]);
    expect(sentAttachments(undefined)).toEqual([]);
  });

  test("matches a file to the name the account's file library numbered it with", () => {
    expect(attachmentNameMatches("alpha.md", "alpha.md")).toBe(true);
    expect(attachmentNameMatches("alpha.md", "alpha(5).md")).toBe(true);
    expect(attachmentNameMatches("Makefile", "Makefile(2)")).toBe(true);
    expect(attachmentNameMatches("alpha.md", "alpha(20261120-110902).md")).toBe(true);
    expect(attachmentNameMatches("alpha.md", "alpha(2026-11-20).md")).toBe(false);
    expect(attachmentNameMatches("alpha.md", "alpha(-5).md")).toBe(false);
    expect(attachmentNameMatches("alpha.md", "alpha(5).csv")).toBe(false);
    expect(attachmentNameMatches("alpha.md", "alphabet.md")).toBe(false);
    expect(attachmentNameMatches("alpha.md", "beta(alpha).md")).toBe(false);
  });

  test("names the first file the request does not carry, and any it carries unasked", () => {
    expect(missingAttachments(["alpha.md", "beta.csv"], sentAttachments(recorded))).toBeUndefined();
    expect(missingAttachments(["alpha.md", "gamma.txt"], sentAttachments(recorded))).toStartWith(
      "file gamma.txt was not attached",
    );
    expect(missingAttachments(["alpha.md"], sentAttachments(recorded))).toStartWith(
      "ChatGPT sent attachments that were not asked for: beta(5).csv",
    );
    expect(missingAttachments([], [])).toBeUndefined();
  });

  test("counts only the three steps of a file's upload, not the page's other file calls", () => {
    expect(isUploadStep(new URL("https://chatgpt.com/backend-api/files"))).toBe(true);
    expect(isUploadStep(new URL("https://chatgpt.com/backend-api/files/process_upload_stream"))).toBe(true);
    expect(isUploadStep(new URL("https://sdmntprwestus.oaiusercontent.com/files/1/raw"))).toBe(true);
    expect(isUploadStep(new URL("https://chatgpt.com/backend-api/files/upload_reservations"))).toBe(false);
    expect(isUploadStep(new URL("https://chatgpt.com/backend-api/file_upload_action_suggestions"))).toBe(false);
    expect(isUploadStep(new URL("https://evil.test/backend-api/files"))).toBe(false);
  });

  test("turns off retrieval indexing in the processing call and leaves the rest of the body alone", () => {
    const body = {
      entry_surface: "chat_composer",
      file_id: "file_1",
      file_name: "note.md",
      index_for_retrieval: true,
      library_persistence_mode: "opportunistic",
      metadata: { store_in_library: true, is_project_thread: false },
      mime_type: "text/markdown",
      use_case: "my_files",
    };
    expect(JSON.parse(withoutRetrievalIndexing(JSON.stringify(body)) ?? "null")).toEqual({
      ...body,
      index_for_retrieval: false,
    });
    expect(withoutRetrievalIndexing(JSON.stringify({ ...body, index_for_retrieval: false }))).toBeUndefined();
    expect(withoutRetrievalIndexing(JSON.stringify({ file_id: "file_1" }))).toBeUndefined();
    expect(withoutRetrievalIndexing("not json")).toBeUndefined();
    expect(withoutRetrievalIndexing("[true]")).toBeUndefined();
    expect(withoutRetrievalIndexing(null)).toBeUndefined();
  });

  test("pauses only processing calls and resumes each with indexing off", async () => {
    const handlers = new Map<string, (event: never) => void>();
    const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let detached = false;
    const cdp = {
      on: (event: string, handler: (event: never) => void) => handlers.set(event, handler),
      send: async (method: string, params?: Record<string, unknown>) => {
        sent.push({ method, params });
        return {};
      },
      detach: async () => {
        detached = true;
      },
    } as unknown as CDPSession;
    const release = await rewriteUploadProcessing(cdp);
    expect(sent).toEqual([
      {
        method: "Fetch.enable",
        params: { patterns: [{ urlPattern: "*/backend-api/files/process_upload_stream*", requestStage: "Request" }] },
      },
    ]);

    const paused = (requestId: string, request: object): void =>
      handlers.get("Fetch.requestPaused")?.({ requestId, request } as never);
    const body = { file_id: "file_1", index_for_retrieval: true };
    paused("1", {
      url: "https://chatgpt.com/backend-api/files/process_upload_stream",
      postData: JSON.stringify(body),
    });
    paused("2", {
      url: "https://chatgpt.com/backend-api/files/process_upload_stream",
      postDataEntries: [{ bytes: Buffer.from(JSON.stringify(body)).toString("base64") }],
    });
    paused("3", { url: "https://evil.test/backend-api/files/process_upload_stream", postData: JSON.stringify(body) });
    await tick();

    const rewritten = Buffer.from(JSON.stringify({ ...body, index_for_retrieval: false })).toString("base64");
    expect(sent.slice(1)).toEqual([
      { method: "Fetch.continueRequest", params: { requestId: "1", postData: rewritten } },
      { method: "Fetch.continueRequest", params: { requestId: "2", postData: rewritten } },
      { method: "Fetch.continueRequest", params: { requestId: "3" } },
    ]);
    await release();
    expect(detached).toBe(true);
  });
});
