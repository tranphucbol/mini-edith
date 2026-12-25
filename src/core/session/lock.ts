import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * The one cross-process claim in mini-edith. A directory is the test-and-set: `mkdir` either creates it or
 * fails with `EEXIST`, atomically, on every filesystem mini-edith runs on.
 *
 * Two files sit inside a held lock and neither may ever carry a credential. `owner.json` records the
 * holding process so a waiter can prove an owner is gone, and is deliberately limited to `pid` and
 * `at`. `claim.json` records a random identifier for this one acquisition, which is what lets
 * `release()` refuse to remove a directory some other process reclaimed and re-took underneath it.
 */

/** The advisory holder metadata a waiter reads to decide whether a lock may be reclaimed. */
export interface LockOwner {
  pid: number;
  at: number;
}

export interface LockStalenessContext {
  now: number;
  isProcessAlive: (pid: number) => boolean;
}

/** Decides whether a recorded owner may be displaced. Each lock chooses its own rule. */
export type LockStaleness = (owner: LockOwner, context: LockStalenessContext) => boolean;

export interface LockHandle {
  /** Removes the lock only while this acquisition still owns it. Idempotent. */
  release(): Promise<void>;
}

export interface DirectoryLock {
  acquire(): Promise<LockHandle>;
}

export interface DirectoryLockOptions {
  /** The lock directory itself; its parent is created with mode `0700` when missing. */
  directory: string;
  /** Builds the error thrown when the lock cannot be taken, given the holder when one is readable. */
  contended: (owner: LockOwner | undefined) => Error;
  /** A lock whose owner cannot be read is never reclaimed, because no owner can be proven absent. */
  stale: LockStaleness;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  isProcessAlive?: (pid: number) => boolean;
  processId?: number;
  randomId?: () => string;
  /** A budget of zero fails fast after exactly one recovery attempt. */
  timeoutMs?: number;
  retryMs?: number;
}

export const defaultLockTimeoutMs = 5_000;
export const defaultLockRetryMs = 25;

const ownerFileName = "owner.json";
const claimFileName = "claim.json";

/**
 * A holder creates the directory before it writes `owner.json`, so a contender that arrives inside that
 * gap reads no owner and would name nobody. The refusal is worth a few milliseconds of re-reading.
 */
const ownerSettleAttempts = 5;
const ownerSettleMs = 10;

/** Where a browser profile's lock lives. One spelling, so a reader of the lock finds the writer's. */
export function profileLockDirectory(profile: string): string {
  return `${profile}.lock`;
}

/**
 * The process a lock names, or undefined when none can be read.
 *
 * Advisory, exactly as `owner.json` is everywhere else: a caller learns who holds a profile without
 * contending for it. Nothing here proves the pid is still alive, so a caller that acts on it must.
 */
export async function readLockOwner(directory: string): Promise<LockOwner | undefined> {
  const record = await readJson(join(directory, ownerFileName));
  if (typeof record?.pid !== "number" || typeof record.at !== "number") return undefined;
  return { pid: record.pid, at: record.at };
}

export function createDirectoryLock(options: DirectoryLockOptions): DirectoryLock {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const isProcessAlive = options.isProcessAlive ?? processIsAlive;
  const processId = options.processId ?? process.pid;
  const randomId = options.randomId ?? (() => randomBytes(12).toString("hex"));
  const timeoutMs = options.timeoutMs ?? defaultLockTimeoutMs;
  const retryMs = options.retryMs ?? defaultLockRetryMs;
  const parent = dirname(options.directory);
  const ownerFile = join(options.directory, ownerFileName);
  const claimFile = join(options.directory, claimFileName);

  const readOwner = (): Promise<LockOwner | undefined> => readLockOwner(options.directory);

  /** The owner a refusal names: read once, then briefly re-read while the holder is still writing it. */
  const settledOwner = async (): Promise<LockOwner | undefined> => {
    for (let attempt = 0; attempt < ownerSettleAttempts; attempt += 1) {
      const owner = await readOwner();
      if (owner) return owner;
      await sleep(ownerSettleMs);
    }
    return await readOwner();
  };

  const readClaim = async (): Promise<string | undefined> => {
    const record = await readJson(claimFile);
    return typeof record?.ownerId === "string" ? record.ownerId : undefined;
  };

  const claim = async (ownerId: string): Promise<{ taken: false } | { taken: true; recorded: boolean }> => {
    await mkdir(parent, { recursive: true, mode: 0o700 });
    try {
      await mkdir(options.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return { taken: false };
    }
    // Both writes are advisory: they only ever enable stale recovery and ownership-checked release.
    await writeFile(ownerFile, JSON.stringify({ pid: processId, at: now() }), { mode: 0o600 }).catch(() => undefined);
    const recorded = await writeFile(claimFile, JSON.stringify({ ownerId }), { mode: 0o600 }).then(
      () => true,
      () => false,
    );
    return { taken: true, recorded };
  };

  const recover = async (): Promise<void> => {
    const owner = await readOwner();
    if (!owner || !options.stale(owner, { now: now(), isProcessAlive })) return;
    await rm(options.directory, { recursive: true, force: true }).catch(() => undefined);
  };

  const handle = (ownerId: string, recorded: boolean): LockHandle => {
    const remove = async (): Promise<void> => {
      // An unrecorded claim falls back to unconditional removal rather than leaking the lock; a
      // recorded one is removed only while the directory still carries this acquisition's identifier.
      if (recorded && (await readClaim()) !== ownerId) return;
      await rm(options.directory, { recursive: true, force: true }).catch(() => undefined);
    };
    // Repeated releases share one removal, so a caller that awaits the second one still observes a
    // freed lock rather than returning while the first is in flight.
    let releasing: Promise<void> | undefined;
    return {
      release: () => (releasing ??= remove()),
    };
  };

  return {
    async acquire() {
      const ownerId = randomId();
      const deadline = now() + timeoutMs;
      const attempts = Math.max(1, Math.ceil(timeoutMs / Math.max(1, retryMs))) + 1;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        const claimed = await claim(ownerId);
        if (claimed.taken) return handle(ownerId, claimed.recorded);
        await recover();
        if (now() >= deadline) break;
        await sleep(retryMs);
      }
      const last = await claim(ownerId);
      if (last.taken) return handle(ownerId, last.recorded);
      throw options.contended(await settledOwner());
    },
  };
}

async function readJson(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
