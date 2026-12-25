import { describe, expect, test } from "bun:test";
import {
  browserExecutable,
  passCheckInPlainBrowser,
  plainBrowserArgs,
  type ClearanceOptions,
  type PlainBrowserProcess,
} from "@/browser/chatgpt-clearance.ts";

/**
 * The plain window is the one part of the Cloudflare fix that runs a browser mini-edith does not drive, so
 * these pin what it may and may not be: the same binary the held session launches, no automation, and
 * a wait that ends on a new clearance reaching disk rather than on a page that merely looks right.
 */

interface FakeWindow {
  spawned: Array<{ executable: string; args: readonly string[] }>;
  signals: string[];
  /** Closes the window as a human would. */
  quit(): void;
  spawn: NonNullable<ClearanceOptions["spawn"]>;
}

function fakeWindow(): FakeWindow {
  const spawned: FakeWindow["spawned"] = [];
  const signals: string[] = [];
  let exit: () => void = () => undefined;
  const exited = new Promise<void>((resolve) => {
    exit = resolve;
  });
  return {
    spawned,
    signals,
    quit: () => exit(),
    spawn: (executable, args): PlainBrowserProcess => {
      spawned.push({ executable, args });
      return {
        exited,
        kill: (signal) => {
          signals.push(signal);
          exit();
        },
      };
    },
  };
}

/** A clock that advances by each sleep, so a two-minute wait costs no real time. */
function fakeClock() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
      await Promise.resolve();
    },
  };
}

function options(
  overrides: Partial<ClearanceOptions> & Pick<ClearanceOptions, "spawn" | "fingerprint">,
): ClearanceOptions {
  const clock = fakeClock();
  return {
    profile: "/profiles/chatgpt",
    launch: {},
    executable: "/browsers/chromium",
    now: clock.now,
    sleep: clock.sleep,
    ...overrides,
  };
}

describe("chatgpt plain-window clearance", () => {
  test("runs the configured binary, or the bundled Chromium when none is configured", () => {
    expect(browserExecutable({ executablePath: "/opt/brave" })).toBe("/opt/brave");
    expect(browserExecutable({ channel: "chrome" })).toBe(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    );
    expect(browserExecutable({}, () => "/bundled/chromium")).toBe("/bundled/chromium");
    expect(browserExecutable({ channel: "chromium" }, () => "/bundled/chromium")).toBe("/bundled/chromium");
  });

  test("opens ChatGPT on the held profile under the mock keychain, and drives nothing", () => {
    const args = plainBrowserArgs("/profiles/chatgpt");
    expect(args).toContain("--user-data-dir=/profiles/chatgpt");
    // Playwright encrypts the profile's cookies under the mock key; without this the window reads none.
    expect(args).toContain("--use-mock-keychain");
    expect(args.at(-1)).toBe("https://chatgpt.com/");
    expect(args.some((arg) => /remote-debugging|enable-automation/.test(arg))).toBe(false);
  });

  test("waits for a new clearance to replace the rejected one, then closes the window", async () => {
    const window = fakeWindow();
    const reads = ["rejected", "rejected", "rejected", "fresh"];
    const outcome = await passCheckInPlainBrowser(
      options({ spawn: window.spawn, fingerprint: async () => reads.shift() ?? "fresh" }),
    );
    expect(outcome).toBe("cleared");
    expect(window.spawned).toEqual([{ executable: "/browsers/chromium", args: plainBrowserArgs("/profiles/chatgpt") }]);
    expect(window.signals).toEqual(["SIGTERM"]);
  });

  test("counts the first clearance on a profile that had none", async () => {
    const window = fakeWindow();
    const reads: Array<string | undefined> = [undefined, undefined, "fresh"];
    const outcome = await passCheckInPlainBrowser(
      options({ spawn: window.spawn, fingerprint: async () => reads.shift() }),
    );
    expect(outcome).toBe("cleared");
  });

  test("gives up after the timeout and still closes the window", async () => {
    const window = fakeWindow();
    const outcome = await passCheckInPlainBrowser(
      options({ spawn: window.spawn, fingerprint: async () => "rejected", timeoutMs: 5_000 }),
    );
    expect(outcome).toBe("timed-out");
    expect(window.signals).toEqual(["SIGTERM"]);
  });

  test("reports a window a human closed before the check passed, without signalling it", async () => {
    const window = fakeWindow();
    let reads = 0;
    const outcome = await passCheckInPlainBrowser(
      options({
        spawn: window.spawn,
        fingerprint: async () => {
          reads += 1;
          if (reads === 2) window.quit();
          return "rejected";
        },
      }),
    );
    expect(outcome).toBe("exited");
    expect(window.signals).toEqual([]);
  });

  test("still counts a clearance that a quitting window flushed on its way out", async () => {
    const window = fakeWindow();
    let reads = 0;
    const outcome = await passCheckInPlainBrowser(
      options({
        spawn: window.spawn,
        fingerprint: async () => {
          reads += 1;
          if (reads === 2) window.quit();
          return reads >= 3 ? "fresh" : "rejected";
        },
      }),
    );
    expect(outcome).toBe("cleared");
  });
});
