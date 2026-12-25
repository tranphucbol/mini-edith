import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createDirectoryLock, type DirectoryLockOptions, type LockOwner } from "@/core/session/lock.ts";

const clock = 1_800_000_000_000;
const sourceRoot = join(import.meta.dirname, "../../../src");

async function withDirectory<T>(run: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "mini-edith-lock-"));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function lockOptions(directory: string, overrides: Partial<DirectoryLockOptions> = {}): DirectoryLockOptions {
  return {
    directory: join(directory, "test.lock"),
    now: () => clock,
    sleep: async () => undefined,
    timeoutMs: 40,
    retryMs: 10,
    stale: (owner, { now, isProcessAlive }) => !isProcessAlive(owner.pid) && now - owner.at > 60_000,
    contended: () => new Error("held by another process"),
    ...overrides,
  };
}

async function sourceFiles(directory: string = sourceRoot): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(path)));
    else if (entry.name.endsWith(".ts")) files.push(relative(sourceRoot, path));
  }
  return files.sort();
}

describe("directory lock", () => {
  test("admits one holder at a time and frees the lock on release", async () => {
    await withDirectory(async (directory) => {
      const lock = createDirectoryLock(lockOptions(directory));

      const held = await lock.acquire();
      await expect(lock.acquire()).rejects.toThrow("held by another process");

      await held.release();
      await expect(stat(join(directory, "test.lock"))).rejects.toThrow();
      await (await lock.acquire()).release();
    });
  });

  test("creates the lock's parent with mode 0700 and keeps the lock beside it", async () => {
    await withDirectory(async (directory) => {
      const parent = join(directory, "credentials");
      const lock = createDirectoryLock(lockOptions(directory, { directory: join(parent, "test.lock") }));

      const held = await lock.acquire();

      if (process.platform === "darwin") expect((await stat(parent)).mode & 0o777).toBe(0o700);
      expect(await readdir(parent)).toEqual(["test.lock"]);
      await held.release();
    });
  });

  test("keeps the lock's files owner-only", async () => {
    await withDirectory(async (directory) => {
      const held = await createDirectoryLock(lockOptions(directory)).acquire();
      const lockDirectory = join(directory, "test.lock");
      expect((await stat(join(lockDirectory, "owner.json"))).mode & 0o777).toBe(0o600);
      expect((await stat(join(lockDirectory, "claim.json"))).mode & 0o777).toBe(0o600);
      await held.release();
    });
  });

  test("names the holder when it refuses", async () => {
    await withDirectory(async (directory) => {
      let refused: LockOwner | undefined;
      const lock = createDirectoryLock(
        lockOptions(directory, {
          processId: 4242,
          contended: (owner) => {
            refused = owner;
            return new Error("busy");
          },
        }),
      );

      const held = await lock.acquire();
      await expect(lock.acquire()).rejects.toThrow("busy");

      expect(refused).toEqual({ pid: 4242, at: clock });
      await held.release();
    });
  });

  test("names a holder that has not finished writing its owner file", async () => {
    await withDirectory(async (directory) => {
      const lockDirectory = join(directory, "test.lock");
      await mkdir(lockDirectory, { recursive: true });

      let refused: LockOwner | undefined;
      let slept = 0;
      const lock = createDirectoryLock(
        lockOptions(directory, {
          timeoutMs: 0,
          retryMs: 1,
          sleep: async () => {
            slept += 1;
            // The holder wins the `mkdir` first and records itself a moment later.
            if (slept === 2)
              await writeFile(join(lockDirectory, "owner.json"), JSON.stringify({ pid: 4242, at: clock }));
          },
          contended: (owner) => {
            refused = owner;
            return new Error("busy");
          },
        }),
      );

      await expect(lock.acquire()).rejects.toThrow("busy");

      expect(refused).toEqual({ pid: 4242, at: clock });
    });
  });

  test("reclaims a lock only when its own staleness rule says so", async () => {
    await withDirectory(async (directory) => {
      const lockDirectory = join(directory, "test.lock");
      const write = async (owner: Record<string, unknown>) => {
        await mkdir(lockDirectory, { recursive: true });
        await writeFile(join(lockDirectory, "owner.json"), JSON.stringify(owner));
      };
      const lock = (overrides: Partial<DirectoryLockOptions> = {}) =>
        createDirectoryLock(lockOptions(directory, { isProcessAlive: () => false, ...overrides }));

      await write({ pid: 999_999, at: clock - 10_000 });
      await expect(lock().acquire()).rejects.toThrow("held by another process");

      await write({ pid: 999_999, at: clock - 120_000 });
      await expect(lock({ isProcessAlive: () => true }).acquire()).rejects.toThrow("held by another process");

      await write({ pid: 999_999, at: clock - 120_000 });
      await (await lock().acquire()).release();

      // A rule that displaces a dead owner at any age is what the browser profile needs.
      await write({ pid: 999_999, at: clock });
      await (await lock({ stale: (owner, { isProcessAlive }) => !isProcessAlive(owner.pid) }).acquire()).release();
    });
  });

  test("never reclaims a lock whose ownership cannot be proven", async () => {
    await withDirectory(async (directory) => {
      const lockDirectory = join(directory, "test.lock");
      await mkdir(lockDirectory, { recursive: true });
      const lock = createDirectoryLock(lockOptions(directory, { isProcessAlive: () => false, stale: () => true }));

      await expect(lock.acquire()).rejects.toThrow("held by another process");

      await writeFile(join(lockDirectory, "owner.json"), "{not json");
      await expect(lock.acquire()).rejects.toThrow("held by another process");
    });
  });

  /**
   * Removing the lock directory unconditionally would let a process whose lock had already been
   * reclaimed delete its successor's.
   */
  test("refuses to release a lock this acquisition no longer owns", async () => {
    await withDirectory(async (directory) => {
      const lockDirectory = join(directory, "test.lock");
      const first = createDirectoryLock(lockOptions(directory));
      const second = createDirectoryLock(
        lockOptions(directory, { now: () => clock + 1, isProcessAlive: () => false, stale: () => true }),
      );

      const stale = await first.acquire();
      const reclaimed = await second.acquire();
      await stale.release();

      expect(await readdir(directory)).toEqual(["test.lock"]);
      await expect(first.acquire()).rejects.toThrow("held by another process");
      await reclaimed.release();
      await expect(stat(lockDirectory)).rejects.toThrow();
    });
  });

  test("releases idempotently", async () => {
    await withDirectory(async (directory) => {
      const lock = createDirectoryLock(lockOptions(directory));

      const first = await lock.acquire();
      await first.release();
      const second = await lock.acquire();
      await first.release();

      await expect(lock.acquire()).rejects.toThrow("held by another process");
      await second.release();
    });
  });

  test("keeps only advisory metadata inside the lock", async () => {
    await withDirectory(async (directory) => {
      const lock = createDirectoryLock(lockOptions(directory, { processId: 4242, randomId: () => "claim-1" }));

      const held = await lock.acquire();

      const lockDirectory = join(directory, "test.lock");
      expect((await readdir(lockDirectory)).sort()).toEqual(["claim.json", "owner.json"]);
      expect(JSON.parse(await readFile(join(lockDirectory, "owner.json"), "utf8"))).toEqual({ pid: 4242, at: clock });
      expect(JSON.parse(await readFile(join(lockDirectory, "claim.json"), "utf8"))).toEqual({ ownerId: "claim-1" });
      await held.release();
    });
  });

  test("fails fast on a zero budget after one recovery attempt", async () => {
    await withDirectory(async (directory) => {
      let slept = 0;
      const lock = createDirectoryLock(
        lockOptions(directory, {
          timeoutMs: 0,
          retryMs: 1,
          sleep: async () => {
            slept += 1;
          },
        }),
      );

      const held = await lock.acquire();
      await expect(lock.acquire()).rejects.toThrow("held by another process");

      expect(slept).toBe(0);
      await held.release();
    });
  });

  test("performs the cross-process claim in exactly one module", async () => {
    const claimants: string[] = [];
    for (const file of await sourceFiles()) {
      const source = await readFile(join(sourceRoot, file), "utf8");
      const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      if (/owner\.json/.test(code) && /mkdir/.test(code)) claimants.push(file);
    }
    expect(claimants).toEqual(["core/session/lock.ts"]);
  });
});
