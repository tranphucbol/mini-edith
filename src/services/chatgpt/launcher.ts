import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { chatgptLogName } from "@/core/data-root.ts";
import { readLockOwner } from "@/core/session/lock.ts";

/**
 * Starting the held session in the background.
 *
 * `serve` runs the daemon in a detached child by default, so the terminal that started it is free and
 * the session survives that shell closing. The child is the same binary invoked with `--foreground`,
 * which is the branch that actually owns the browser; this module only starts it and waits for its
 * socket to answer. Decision 011 records why the session is held at all.
 */

/** Where a backgrounded daemon's own output goes, under the data root. */
export const daemonLogName = chatgptLogName;

const defaultStartTimeoutMs = 120_000;
const defaultPollMs = 500;

/** The detached spawn, injectable so no test forks a process. */
export type DaemonSpawn = (launcherPath: string, logPath: string, area: string) => void;

/** What a status probe reports, or undefined when nothing is listening on the socket. */
export type DaemonProbe = () => Promise<DaemonState | undefined>;

export interface DaemonState {
  /** Whether the answering daemon still owns a browser window, which a reachable socket does not imply. */
  browserOpen: boolean;
  signedIn: boolean;
  /**
   * Whether an interstitial, not a missing session, is why `signedIn` is false: Cloudflare's check for
   * ChatGPT, Google's unusual-traffic page for Gemini.
   */
  challenged?: boolean;
}

export interface BackgroundStartOptions {
  /** The `mini-edith` entry point to re-invoke, normally `process.argv[1]`. */
  launcherPath: string;
  logPath: string;
  probe: DaemonProbe;
  spawnDaemon?: DaemonSpawn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  pollMs?: number;
  /** The command area re-invoked as `<area> serve --foreground`; the Gemini daemon shares this launcher. */
  area?: "chatgpt" | "gemini";
}

const areaTitles = { chatgpt: "ChatGPT", gemini: "Gemini" } as const;

export interface BackgroundStart extends DaemonState {
  /** False when a daemon was already listening, so nothing was spawned. */
  spawned: boolean;
}

/**
 * Ensures a daemon is listening, spawning one if not, and returns its first reported state.
 *
 * The socket is the readiness signal rather than the child's exit code or a sleep: the child binds it
 * only after the browser is up, so a probe that answers proves the session is genuinely serving.
 */
export async function startBackgroundDaemon(options: BackgroundStartOptions): Promise<BackgroundStart> {
  const running = await options.probe();
  if (running) return { spawned: false, ...running };

  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? defaultStartTimeoutMs;
  const pollMs = options.pollMs ?? defaultPollMs;

  const area = options.area ?? "chatgpt";
  (options.spawnDaemon ?? spawnDetachedDaemon)(options.launcherPath, options.logPath, area);

  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    await sleep(pollMs);
    const status = await options.probe();
    if (status) return { spawned: true, ...status };
  }
  throw new Error(
    `The ${areaTitles[area]} session did not start within ${Math.round(timeoutMs / 1_000)}s. Its log is at ${options.logPath}`,
  );
}

/** How a fallback stop ended: the process was signalled, was already gone, or could not be named. */
export type HeldDaemonStop =
  { outcome: "signalled"; pid: number } | { outcome: "gone"; pid: number } | { outcome: "unknown" };

export interface HeldDaemonStopOptions {
  /** The daemon's profile lock, whose `owner.json` names the process holding the session. */
  lockDirectory: string;
  signal?: (pid: number) => void;
  readOwner?: typeof readLockOwner;
}

/**
 * Stops a daemon that answered its socket but would not accept the `stop` frame.
 *
 * A daemon that checks the version of every frame refuses `stop` for the same reason it refuses
 * everything else, which would make the restart its own refusal prescribes impossible to carry out. The profile lock is the way through: the serving process holds
 * it for the whole of its life, so `owner.json` names the pid. SIGTERM rather than SIGKILL because
 * `serve` handles it exactly as Ctrl-C, closing the browser and releasing that same lock; a kill would
 * strand both. Nothing is signalled that the lock does not name, so this can never reach a process
 * that was not holding the ChatGPT session.
 */
export async function stopHeldDaemon(options: HeldDaemonStopOptions): Promise<HeldDaemonStop> {
  const owner = await (options.readOwner ?? readLockOwner)(options.lockDirectory);
  if (!owner) return { outcome: "unknown" };
  try {
    (options.signal ?? sendTermination)(owner.pid);
  } catch {
    // Only ESRCH is expected — the lock outliving its holder — and a caller wanting the session gone
    // has already got what it asked for either way.
    return { outcome: "gone", pid: owner.pid };
  }
  return { outcome: "signalled", pid: owner.pid };
}

function sendTermination(pid: number): void {
  process.kill(pid, "SIGTERM");
}

/**
 * Spawns the daemon detached with its output redirected to a file.
 *
 * `detached` plus `unref` is what lets the parent exit while the child keeps the browser open, and the
 * log is opened 0o600 because the daemon prints the profile path and sign-in state.
 */
export function spawnDetachedDaemon(launcherPath: string, logPath: string, area = "chatgpt"): void {
  const logFd = openSync(logPath, "w", 0o600);
  try {
    const child = spawn(process.execPath, [launcherPath, area, "serve", "--foreground"], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
    child.unref();
  } finally {
    closeSync(logFd);
  }
}
