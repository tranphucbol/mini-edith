import { spawn as spawnProcess } from "node:child_process";
import { join } from "node:path";
import { chromium } from "playwright";
import type { BrowserLaunch } from "@/core/config.ts";
import type { Logger } from "@/core/debug.ts";
import { cookieFingerprint } from "@/core/session/chromium-profile.ts";

/**
 * Passing ChatGPT's Cloudflare check once in an ordinary, unautomated window on mini-edith's own profile.
 *
 * Measured Oct 4–5 2026, on Chrome 153 and on the bundled Chrome for Testing 151 alike: a
 * `cf_clearance` the page earns while Playwright drives it is rejected on the next launch, and the
 * challenge then never clears under automation. The same binary on the same profile, started without
 * Playwright, passes the check in about three seconds, and every Playwright launch afterwards is
 * accepted. Decision 018 records why that is a check passed rather than one evaded.
 */

/** The page the plain window opens, and the cookie it is waiting for. */
const checkUrl = "https://chatgpt.com/";
const clearanceCookie = { name: "cf_clearance", domain: "chatgpt.com" } as const;

/**
 * Chromium commits its cookie jar every thirty seconds and loses whatever is uncommitted on SIGTERM, so
 * the window is held until the new clearance is on disk rather than until the page looks right. Three
 * seconds of challenge plus one commit is the expected wait; the rest is room for a human to click.
 */
export const defaultClearanceTimeoutMs = 120_000;
const clearancePollMs = 1_000;
const exitGraceMs = 5_000;

/**
 * Where Playwright finds each branded channel on macOS. The plain window must be the very binary the
 * held session launches, since the clearance is bound to that browser.
 */
const channelExecutables: Readonly<Record<string, string>> = {
  chrome: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "chrome-beta": "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
  "chrome-dev": "/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev",
  "chrome-canary": "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
  msedge: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "msedge-beta": "/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta",
  "msedge-dev": "/Applications/Microsoft Edge Dev.app/Contents/MacOS/Microsoft Edge Dev",
  "msedge-canary": "/Applications/Microsoft Edge Canary.app/Contents/MacOS/Microsoft Edge Canary",
};

/** The binary a launch with these settings runs: the configured one, else the bundled Chromium. */
export function browserExecutable(
  launch: BrowserLaunch,
  bundled: () => string = () => chromium.executablePath(),
): string {
  if (launch.executablePath) return launch.executablePath;
  if (launch.channel && launch.channel !== "chromium") {
    const executable = channelExecutables[launch.channel];
    if (!executable) throw new Error(`mini-edith does not know where the "${launch.channel}" browser is installed.`);
    return executable;
  }
  return bundled();
}

/**
 * The flags the plain window runs with, and nothing that drives it.
 *
 * `--use-mock-keychain` is load-bearing, not cosmetic: Playwright launches with it on macOS, so the
 * profile's cookies are encrypted under the mock key. Without it the window could read none of them,
 * and would write its clearance under a key the held session cannot read back.
 */
export function plainBrowserArgs(profile: string, url: string = checkUrl): string[] {
  return [
    `--user-data-dir=${profile}`,
    "--use-mock-keychain",
    "--password-store=basic",
    "--no-first-run",
    "--no-default-browser-check",
    url,
  ];
}

/** A started plain window, reduced to what the wait needs. */
export interface PlainBrowserProcess {
  /** Resolves when the process exits, for whatever reason. */
  exited: Promise<void>;
  kill(signal: NodeJS.Signals): void;
}

export type PlainBrowserSpawn = (executable: string, args: readonly string[]) => PlainBrowserProcess;

const spawnPlainBrowser: PlainBrowserSpawn = (executable, args) => {
  const child = spawnProcess(executable, [...args], { stdio: "ignore" });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  return { exited, kill: (signal) => child.kill(signal) };
};

export interface ClearanceOptions {
  /** The held profile. The caller owns its lock and has closed every Playwright window on it. */
  profile: string;
  launch: BrowserLaunch;
  logger?: Logger;
  timeoutMs?: number;
  spawn?: PlainBrowserSpawn;
  fingerprint?: (cookieStore: string) => Promise<string | undefined>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  executable?: string;
  /**
   * The page to open and the cookie to wait for, when not ChatGPT's clearance. Gemini's sign-in waits
   * for Google's session cookie the same way (decision 019).
   */
  target?: { url: string; cookie: { name: string; domain: string }; area: string };
}

/** What one plain window achieved. */
export type ClearanceOutcome = "cleared" | "timed-out" | "exited";

/**
 * Opens ChatGPT in the plain browser on the held profile and waits for a new clearance to reach disk.
 *
 * A new clearance rather than any clearance, because the profile usually arrives carrying the rejected
 * one; its ciphertext is read first and the wait ends only when that changes. The window is closed in
 * every outcome, so the caller can relaunch the held session on the same profile straight after.
 */
export async function passCheckInPlainBrowser(options: ClearanceOptions): Promise<ClearanceOutcome> {
  const cookieStore = join(options.profile, "Default", "Cookies");
  const cookie = options.target?.cookie ?? clearanceCookie;
  const fingerprint = options.fingerprint ?? ((store: string) => cookieFingerprint(store, cookie.name, cookie.domain));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const executable = options.executable ?? browserExecutable(options.launch);

  const before = await fingerprint(cookieStore).catch(() => undefined);
  const child = (options.spawn ?? spawnPlainBrowser)(
    executable,
    plainBrowserArgs(options.profile, options.target?.url ?? checkUrl),
  );
  let exited = false;
  void child.exited.then(() => {
    exited = true;
  });
  options.logger?.log({
    level: "info",
    message: options.target
      ? `${options.target.area}.auth plain window opened`
      : "chatgpt.clearance plain window opened",
  });

  try {
    const deadline = now() + (options.timeoutMs ?? defaultClearanceTimeoutMs);
    const cleared = async (): Promise<boolean> => {
      const current = await fingerprint(cookieStore).catch(() => undefined);
      return current !== undefined && current !== before;
    };
    while (now() < deadline) {
      await sleep(clearancePollMs);
      // Exit is noted before the read, so a window a human quit, which flushes its jar on the way out,
      // still counts if the clearance made it to disk.
      const gone = exited;
      if (await cleared()) return "cleared";
      if (gone) return "exited";
    }
    return "timed-out";
  } finally {
    if (!exited) {
      child.kill("SIGTERM");
      const forced = setTimeout(() => child.kill("SIGKILL"), exitGraceMs);
      await child.exited;
      clearTimeout(forced);
    }
  }
}
