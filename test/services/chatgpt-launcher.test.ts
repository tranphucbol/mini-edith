import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  spawnDetachedDaemon,
  startBackgroundDaemon,
  stopHeldDaemon,
  type BackgroundStartOptions,
  type DaemonState,
} from "@/services/chatgpt/launcher.ts";

/**
 * The detached spawn and the clock are both injected, so the start tests run the real waiting logic
 * without forking a process or spending real time. `spawnDetachedDaemon` itself is run against a script
 * that only prints its arguments, so no browser starts.
 */

const logPath = "/tmp/mini-edith-test-chatgpt.log";

/** A probe that answers `undefined` for the first `silentCalls` reads, then reports the given state. */
function probeAfter(
  silentCalls: number,
  state: Partial<DaemonState> = {},
): { probe: () => Promise<DaemonState | undefined> } {
  let calls = 0;
  return {
    probe: async () => {
      calls += 1;
      return calls > silentCalls ? { signedIn: true, browserOpen: true, ...state } : undefined;
    },
  };
}

function options(overrides: Partial<BackgroundStartOptions> = {}): {
  options: BackgroundStartOptions;
  spawns: string[];
  sleeps: number[];
} {
  const spawns: string[] = [];
  const sleeps: number[] = [];
  // Time only advances when the subject sleeps, so the deadline is driven by polls rather than wall time.
  let clock = 0;
  return {
    spawns,
    sleeps,
    options: {
      launcherPath: "/opt/mini-edith/mini-edith.js",
      logPath,
      probe: async () => undefined,
      spawnDaemon: (launcher) => spawns.push(launcher),
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      now: () => clock,
      timeoutMs: 5_000,
      pollMs: 500,
      ...overrides,
    },
  };
}

describe("ChatGPT background start", () => {
  test("reports an already running daemon without spawning another", async () => {
    const fixture = options({ probe: async () => ({ signedIn: true, browserOpen: true }) });
    expect(await startBackgroundDaemon(fixture.options)).toEqual({ spawned: false, signedIn: true, browserOpen: true });
    // The profile is single writer, so a second spawn would only fail on the lock.
    expect(fixture.spawns).toEqual([]);
    expect(fixture.sleeps).toEqual([]);
  });

  test("spawns the launcher once and reports the state the socket first answers with", async () => {
    const fixture = options(probeAfter(2));
    expect(await startBackgroundDaemon(fixture.options)).toEqual({ spawned: true, signedIn: true, browserOpen: true });
    expect(fixture.spawns).toEqual(["/opt/mini-edith/mini-edith.js"]);
    // The pre-spawn probe consumes the first silent read, so two polls follow: one silent, one answering.
    expect(fixture.sleeps).toEqual([500, 500]);
  });

  test("carries a signed out daemon through instead of treating it as not started", async () => {
    const fixture = options(probeAfter(1, { signedIn: false }));
    expect(await startBackgroundDaemon(fixture.options)).toEqual({ spawned: true, signedIn: false, browserOpen: true });
  });

  test("carries a daemon that has lost its window through as its own state", async () => {
    // A reachable socket is not a live browser. Collapsing the two is what let `serve` answer "already
    // running" for a daemon that could no longer accept a prompt.
    const fixture = options({ probe: async () => ({ signedIn: false, browserOpen: false }) });
    expect(await startBackgroundDaemon(fixture.options)).toEqual({
      spawned: false,
      signedIn: false,
      browserOpen: false,
    });
    expect(fixture.spawns).toEqual([]);
  });

  test("names the timeout and the log when the socket never answers", async () => {
    const fixture = options();
    await expect(startBackgroundDaemon(fixture.options)).rejects.toThrow(
      `The ChatGPT session did not start within 5s. Its log is at ${logPath}`,
    );
    // Spawned once despite every poll failing, so a stuck child is never piled on.
    expect(fixture.spawns).toEqual(["/opt/mini-edith/mini-edith.js"]);
    expect(fixture.sleeps).toHaveLength(10);
  });

  test("propagates a probe failure rather than reading it as an absent socket", async () => {
    const fixture = options({
      probe: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    // Mapping "nothing is listening" to `undefined` belongs to the caller, which knows which errors mean
    // an absent socket. Guessing here would turn a genuine client fault into a spawn.
    await expect(startBackgroundDaemon(fixture.options)).rejects.toThrow("ECONNREFUSED");
    expect(fixture.spawns).toEqual([]);
  });
});

describe("detached daemon spawn", () => {
  test.each(["chatgpt", "gemini"])("writes the %s daemon's output to an owner-only log", async (area) => {
    const directory = await mkdtemp(join(tmpdir(), "mini-edith-launcher-"));
    try {
      const launcher = join(directory, "launcher.mjs");
      const log = join(directory, `${area}.log`);
      await writeFile(launcher, 'console.log(process.argv.slice(2).join(" "));\n');

      spawnDetachedDaemon(launcher, log, area);
      expect((await stat(log)).mode & 0o777).toBe(0o600);

      const deadline = Date.now() + 4_000;
      while (!(await readFile(log, "utf8")).endsWith("\n") && Date.now() < deadline) await Bun.sleep(20);
      expect(await readFile(log, "utf8")).toBe(`${area} serve --foreground\n`);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("ChatGPT held daemon stop", () => {
  const lockDirectory = "/tmp/mini-edith-test-chatgpt-browser.lock";

  test("signals the process the profile lock names", async () => {
    const signalled: number[] = [];
    expect(
      await stopHeldDaemon({
        lockDirectory,
        readOwner: async () => ({ pid: 4242, at: 0 }),
        signal: (pid) => signalled.push(pid),
      }),
    ).toEqual({ outcome: "signalled", pid: 4242 });
    // SIGTERM and nothing stronger: `serve` handles it as Ctrl-C, so the browser closes and the lock is
    // released. A kill would leave both behind and the next `serve` contending with a lock nobody holds.
    expect(signalled).toEqual([4242]);
  });

  test("reports a lock that outlived its holder rather than failing", async () => {
    expect(
      await stopHeldDaemon({
        lockDirectory,
        readOwner: async () => ({ pid: 4242, at: 0 }),
        signal: () => {
          throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
        },
      }),
    ).toEqual({ outcome: "gone", pid: 4242 });
  });

  test("signals nothing when no owner can be read", async () => {
    const signalled: number[] = [];
    // The lock is the only thing that may name a target, so an unreadable one ends the attempt. Guessing
    // at a process by name is how a stop would reach something that never held the session.
    expect(
      await stopHeldDaemon({ lockDirectory, readOwner: async () => undefined, signal: (pid) => signalled.push(pid) }),
    ).toEqual({ outcome: "unknown" });
    expect(signalled).toEqual([]);
  });
});
