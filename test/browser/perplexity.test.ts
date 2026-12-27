import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { BrowserContext } from "playwright";
import type { ClearanceOptions, ClearanceOutcome } from "@/browser/chatgpt-clearance.ts";
import { PerplexityBrowser } from "@/browser/perplexity.ts";
import type { Config } from "@/core/config.ts";
import { MiniEdithError } from "@/core/errors.ts";
import type { ImportedCookie } from "@/core/session/chromium-profile.ts";
import type { DirectoryLock } from "@/core/session/lock.ts";

const secret = "sensitive-session-material";
const sessionName = "__Secure-next-auth.session-token";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "mini-edith-perplexity-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function harness(
  options: {
    signedIn?: boolean[];
    outcome?: ClearanceOutcome;
    /** How many writes the jar refuses, counting from the first. */
    refuseCookies?: number;
    stored?: string[];
    refuseReading?: boolean;
    refuseLaunch?: boolean;
    /** The page title each launched browser shows; `hangs` never answers. */
    titles?: string[];
    refuseGoto?: boolean;
    /** Closing the browser never answers, as after a signal during its launch. */
    closeHangs?: boolean;
    pageless?: boolean;
    browser?: Config["browser"];
  } = {},
) {
  const answers = [...(options.signedIn ?? [])];
  const events: string[] = [];
  const windows: ClearanceOptions[] = [];
  const launches: ({ headless: boolean } & Config["browser"])[] = [];
  let jar: ImportedCookie[] = (options.stored ?? []).map((name) => cookie({ name, value: "old" }));
  let held = false;
  let writes = 0;
  const heldInWindow: boolean[] = [];
  const lock = {
    acquire: async () => {
      if (held) throw new Error("held twice");
      held = true;
      return { release: async () => void (held = false) };
    },
  } as unknown as DirectoryLock;
  let onClose = (): void => undefined;
  const context = {
    newPage: async () => {
      throw new Error(`Target closed: ${secret}`);
    },
    pages: () =>
      options.pageless
        ? []
        : [
            {
              goto: async (url: string) => {
                events.push(`goto ${url}`);
                if (options.refuseGoto) throw new Error("net::ERR_INTERNET_DISCONNECTED");
              },
              isClosed: () => false,
              evaluate: async () => answers.shift() ?? false,
              url: () => "https://www.perplexity.ai/",
              title: async () => {
                const title = options.titles?.[launches.length - 1] ?? "Perplexity";
                return title === "hangs" ? new Promise<string>(() => undefined) : title;
              },
            },
          ],
    once: (_event: string, listener: () => void) => void (onClose = listener),
    cookies: async () => {
      if (options.refuseReading) throw new Error(`cookies failed: ${secret}`);
      return jar;
    },
    clearCookies: async (filter: { name: string }) => void (jar = jar.filter((entry) => entry.name !== filter.name)),
    addCookies: async (cookies: ImportedCookie[]) => {
      writes += 1;
      if (writes <= (options.refuseCookies ?? 0)) throw new Error(`Invalid cookie fields: ${JSON.stringify(cookies)}`);
      jar.push(...cookies);
    },
    close: async () => {
      events.push("close");
      onClose();
      if (options.closeHangs) await new Promise(() => undefined);
    },
  } as unknown as BrowserContext;
  const browser = new PerplexityBrowser(
    { perplexityProfile: join(directory, "perplexity-browser"), browser: options.browser ?? {} } as Config,
    undefined,
    async (_profile, launch) => {
      launches.push(launch);
      events.push("launch");
      if (options.refuseLaunch) throw new Error(`Failed to launch: --token=${secret}`);
      return context;
    },
    lock,
    async (request) => {
      windows.push(request);
      heldInWindow.push(held);
      return options.outcome ?? "cleared";
    },
    { sessionMs: 20, closeMs: 20 },
  );
  return {
    browser,
    events,
    windows,
    launches,
    jar: () => jar,
    held: () => held,
    heldInWindow,
    loseWindow: () => onClose(),
  };
}

function cookie(overrides: Partial<ImportedCookie> = {}): ImportedCookie {
  return {
    name: sessionName,
    value: secret,
    domain: "www.perplexity.ai",
    path: "/",
    expires: -1,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    ...overrides,
  };
}

describe("Perplexity sign-in", () => {
  test("opens no window for a profile that is already signed in", async () => {
    const { browser, windows, held } = harness({ signedIn: [true] });
    expect(await browser.authenticate()).toBe("already-signed-in");
    expect(windows).toEqual([]);
    expect(held()).toBe(false);
  });

  test("signs in through the plain window on Perplexity's own page", async () => {
    const { browser, windows, launches, heldInWindow } = harness({ signedIn: [false, true] });
    expect(await browser.authenticate()).toBe("signed-in");
    // Only the questions before and after are headless; the sign-in itself is the ordinary window.
    expect(windows).toHaveLength(1);
    expect(launches.map((launch) => launch.headless)).toEqual([true, true]);
    // Another mini-edith process must not open the profile while the user signs in to it.
    expect(heldInWindow).toEqual([true]);
    expect((await stat(join(directory, "perplexity-browser"))).mode & 0o777).toBe(0o700);
    expect(windows[0]?.target?.url).toBe(
      "https://www.perplexity.ai/auth/signin?callbackUrl=https%3A%2F%2Fwww.perplexity.ai%2F",
    );
  });

  test("believes Perplexity rather than the window when the user quits it", async () => {
    const { browser } = harness({ signedIn: [false, true], outcome: "exited" });
    expect(await browser.authenticate()).toBe("signed-in");
  });

  test("fails when Perplexity still names no account", async () => {
    const { browser, held } = harness({ outcome: "exited" });
    await expect(browser.authenticate()).rejects.toThrow("does not report a signed-in account");
    expect(held()).toBe(false);
  });
});

describe("the held Perplexity browser", () => {
  const check = "Just a moment...";

  test("runs headless in the full Chromium, or in the browser the settings name", async () => {
    const cases: [Config["browser"], object][] = [
      [{}, { headless: true, channel: "chromium" }],
      [{ channel: "chrome" }, { headless: true, channel: "chrome" }],
      [{ executablePath: "/opt/x" }, { headless: true, executablePath: "/opt/x" }],
    ];
    for (const [setting, expected] of cases) {
      const { browser, launches } = harness({ browser: setting });
      await browser.start();
      expect(launches).toEqual([expected] as typeof launches);
      expect(browser.headless()).toBe(true);
    }
  });

  test("reopens headed once when the headless page is a bot check, after the first browser is gone", async () => {
    // The second title is a check as well: the headed window keeps it, and no third browser starts.
    for (const titles of [[check], [check, check, "Perplexity"]]) {
      const { browser, launches, events, held } = harness({ titles, signedIn: [true] });
      await browser.start();
      expect(launches.map((launch) => launch.headless)).toEqual([true, false]);
      const load = "goto https://www.perplexity.ai";
      expect(events).toEqual(["launch", load, "close", "launch", load]);
      expect(browser.headless()).toBe(false);
      expect(await browser.challenged()).toBe(titles.length > 1);
      expect(held()).toBe(true);
    }
  });

  test("stays headless when the page is signed out, silent, or out of reach", async () => {
    for (const options of [{ signedIn: [false] }, { titles: ["hangs"] }, { titles: ["Error 502"] }]) {
      const { browser, launches } = harness(options);
      await browser.start();
      expect(launches).toHaveLength(1);
    }
    const offline = harness({ refuseGoto: true, titles: [check] });
    await expect(offline.browser.start()).rejects.toThrow("Check the network connection");
    expect(offline.launches).toHaveLength(1);
    expect(offline.held()).toBe(false);
  });

  test("does not try a window when the browser cannot start headless", async () => {
    const { browser, launches } = harness({ refuseLaunch: true, browser: { executablePath: "/opt/x" } });
    await expect(browser.start()).rejects.toThrow('configured by "browser.executablePath"');
    expect(launches).toHaveLength(1);
  });
});

describe("a Perplexity browser that ends", () => {
  test("frees the profile when a signal during either launch leaves a close that never answers", async () => {
    const first = harness({ refuseGoto: true, closeHangs: true });
    await expect(first.browser.start()).rejects.toThrow("Check the network connection");
    expect(first.held()).toBe(false);
    const { browser, held } = harness({ titles: ["Just a moment...", "Perplexity"], closeHangs: true });
    await browser.start();
    await browser.close();
    expect(held()).toBe(false);
  });

  test("closes a browser that opened without a page", async () => {
    const { browser, events, held } = harness({ pageless: true });
    await expect(browser.start()).rejects.toThrow("opened without a page");
    expect(events).toEqual(["launch", "close"]);
    expect(held()).toBe(false);
  });

  test("tells the daemon when the browser is lost, but not when mini-edith closes it", async () => {
    const outcomes: boolean[] = [];
    for (const lose of [true, false]) {
      const { browser, loseWindow, held } = harness();
      await browser.start();
      let told = false;
      browser.onWindowLost(() => (told = true));
      if (lose) loseWindow();
      else await browser.close();
      await Bun.sleep(1);
      expect(held()).toBe(false);
      outcomes.push(told);
    }
    expect(outcomes).toEqual([true, false]);
  });
});

describe("a Perplexity browser that does not start", () => {
  test.each([
    [{}, "docs/guide/install.md#download-the-browser"],
    [{ channel: "chrome" }, 'configured by "browser.channel"'],
    [{ executablePath: "/opt/x" }, 'configured by "browser.executablePath"'],
  ])("is reported without Playwright's own words, and frees the profile (%j)", async (browser, message) => {
    const { browser: perplexity, held } = harness({ refuseLaunch: true, browser });
    const error = (await perplexity.start().catch((reason: unknown) => reason)) as MiniEdithError;
    expect(error).toBeInstanceOf(MiniEdithError);
    expect(error.message).toContain(message);
    expect(Bun.inspect(error)).not.toContain(secret);
    expect(held()).toBe(false);
  });
});

describe("Perplexity session import", () => {
  test("replaces the stored session, opens no page, and reports names only", async () => {
    const { browser, events, jar } = harness({ stored: [sessionName, "cf_clearance"] });
    const result = await browser.importSession([cookie()]);
    expect(result).toEqual({ sessionCookies: [sessionName] });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(jar().map((entry) => entry.value)).toEqual([secret]);
    expect(events).toEqual(["launch", "close"]);
  });

  test("never repeats a cookie value from a failed write", async () => {
    const { browser, held, jar } = harness({ refuseCookies: 1, stored: [sessionName, "cf_clearance"] });
    const error = await browser.importSession([cookie()]).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(Bun.inspect(error)).not.toContain(secret);
    expect((error as Error).message).toBe(
      "The imported Perplexity cookies could not be written. The profile was put back as it was before the import.",
    );
    expect(jar().map(({ name, value }) => [name, value])).toEqual([
      [sessionName, "old"],
      ["cf_clearance", "old"],
    ]);
    expect(held()).toBe(false);
  });

  test("repeats nothing of the browser's own error when the profile cannot be read", async () => {
    const { browser, held } = harness({ refuseReading: true });
    const error = await browser.importSession([cookie()]).catch((reason: unknown) => reason);
    expect((error as Error).message).toBe("The Perplexity profile's cookies could not be read.");
    expect(Bun.inspect(error)).not.toContain(secret);
    expect(held()).toBe(false);
  });

  test("leaves the stored session alone when the source browser holds none", async () => {
    const { browser, events, jar } = harness({ stored: [sessionName] });
    for (const cookies of [[], [cookie({ name: "pplx.visitor-id" })], [cookie({ value: "" })]]) {
      await expect(browser.importSession(cookies)).rejects.toThrow("carries no Perplexity session");
    }
    expect(jar().map((entry) => entry.value)).toEqual(["old"]);
    expect(events).toEqual([]);
  });

  test("says so when the earlier session could not be put back either", async () => {
    const { browser } = harness({ refuseCookies: 2, stored: [sessionName] });
    const error = await browser.importSession([cookie()]).catch((reason: unknown) => reason);
    expect(Bun.inspect(error)).not.toContain(secret);
    expect((error as Error).message).toEndWith("could not be put back either, so sign in again.");
  });
});
