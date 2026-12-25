import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  DebugFileSink,
  debugLogFailureMessage,
  debugLogPath,
  debugLogSizeLimit,
  createTraceId,
  formatDebugTimestamp,
  nodeDebugFileSystem,
  rotatedDebugLogName,
  type DebugFileSystem,
} from "@/core/debug-file.ts";

const directory = "/data/mini-edith";
const path = debugLogPath(directory);
/** Stamped as `2026-08-13 09:14:02.881`. */
const instant = Date.parse("2026-08-13T09:14:02.881Z");

interface FakeFileSystem extends DebugFileSystem {
  lines: () => string[];
  renames: () => Array<{ from: string; to: string }>;
  opens: () => string[];
  closes: () => number;
  directories: () => string[];
}

function fakeFileSystem(options: { size?: number; failOn?: "ensureDirectory" | "open" | "write"; code?: string } = {}) {
  let written = "";
  const renames: Array<{ from: string; to: string }> = [];
  const opens: string[] = [];
  const directories: string[] = [];
  let closes = 0;
  let writes = 0;
  const fail = (stage: string) => {
    if (options.failOn === stage) {
      const error = new Error(`${options.code ?? "EACCES"}: permission denied, ${stage} '${path}'`);
      throw error;
    }
  };
  const fs: FakeFileSystem = {
    size: () => options.size ?? 0,
    ensureDirectory(target) {
      fail("ensureDirectory");
      directories.push(target);
    },
    rename(from, to) {
      renames.push({ from, to });
    },
    open(target) {
      fail("open");
      opens.push(target);
      return 7;
    },
    write(handle, text) {
      writes += 1;
      // The failure latch is proven mid-run, after the start record has already been written.
      if (options.failOn === "write" && writes > 1) throw new Error("ENOSPC: no space left on device, write");
      if (handle !== 7) throw new Error(`Unexpected handle: ${handle}`);
      written += text;
    },
    close() {
      closes += 1;
    },
    lines: () => written.split("\n").filter(Boolean),
    renames: () => renames,
    opens: () => opens,
    closes: () => closes,
    directories: () => directories,
  };
  return fs;
}

function sink(fileSystem: DebugFileSystem, writeError: (message: string) => void = () => undefined): DebugFileSink {
  return new DebugFileSink({
    directory,
    traceId: "7f3a9c21",
    version: "9.8.7",
    command: "gemini status",
    clock: () => instant,
    writeError,
    fileSystem,
  });
}

describe("formatDebugTimestamp", () => {
  test("stamps an instant in UTC whatever the process's time zone", () => {
    const zone = process.env.TZ;
    const hours = new Set<number>();
    try {
      for (const other of ["Pacific/Kiritimati", "America/New_York", "UTC"]) {
        process.env.TZ = other;
        hours.add(new Date(instant).getHours());
        expect(formatDebugTimestamp(instant)).toBe("2026-08-13 09:14:02.881");
      }
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
    // Proves the zones above took effect, so the equal stamps mean something.
    expect(hours.size).toBe(3);
  });

  test("pads every field, including a sub-hundred millisecond", () => {
    expect(formatDebugTimestamp(Date.parse("2026-01-02T02:03:04.005Z"))).toBe("2026-01-02 02:03:04.005");
  });

  test("turns the date over at midnight UTC", () => {
    const midnight = Date.parse("2026-08-14T00:00:00.000Z");
    expect(formatDebugTimestamp(midnight - 1)).toBe("2026-08-13 23:59:59.999");
    expect(formatDebugTimestamp(midnight)).toBe("2026-08-14 00:00:00.000");
  });
});

describe("createTraceId", () => {
  test("is eight hex characters, short enough to read off a terminal", () => {
    expect(createTraceId()).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe("DebugFileSink", () => {
  test("brackets a run with a start record naming the version and command and an end record", () => {
    const fs = fakeFileSystem();
    const file = sink(fs);

    file.write({ level: "debug", message: "config.load", durationMs: 4.2 });
    file.finish("ok", 4259, true);

    expect(fs.lines()).toEqual([
      "2026-08-13 09:14:02.881 7f3a9c21 --- mini-edith 9.8.7 gemini status (UTC)",
      "2026-08-13 09:14:02.881 7f3a9c21 config.load: 4.2 ms",
      "2026-08-13 09:14:02.881 7f3a9c21 === ok, total: 4259.0 ms",
    ]);
    expect(fs.directories()).toEqual([directory]);
    expect(fs.closes()).toBe(1);
  });

  test("names the outcome of a run that threw", () => {
    const fs = fakeFileSystem();
    sink(fs).finish("failed", 12, true);
    expect(fs.lines().at(-1)).toBe("2026-08-13 09:14:02.881 7f3a9c21 === failed, total: 12.0 ms");
  });

  // The bracket is structural: a file whose runs are not delimited cannot be read at any level.
  test("writes the end record even when the level suppressed every timing", () => {
    const fs = fakeFileSystem();
    sink(fs).finish("ok", 5, false);
    expect(fs.lines().at(-1)).toBe("2026-08-13 09:14:02.881 7f3a9c21 === ok, total: 5.0 ms");
  });

  test("carries the trace id on every line, so overlapping runs stay legible", () => {
    const fs = fakeFileSystem();
    const file = sink(fs);

    file.write({ level: "warn", message: "gemini.auth.missing" });
    file.write({ level: "trace", message: "gemini.request", fields: { method: "GET" } });
    file.finish("ok", 1, true);

    for (const line of fs.lines()) expect(line).toContain(" 7f3a9c21 ");
  });

  test("leaves the file untouched when no record is emitted", () => {
    const fs = fakeFileSystem();
    sink(fs);
    expect(fs.opens()).toEqual([]);
    expect(fs.lines()).toEqual([]);
  });

  test("rotates one generation when the log is over the size limit", () => {
    const fs = fakeFileSystem({ size: debugLogSizeLimit + 1 });
    sink(fs).write({ level: "debug", message: "config.load", durationMs: 1 });
    expect(fs.renames()).toEqual([{ from: path, to: `${directory}/${rotatedDebugLogName}` }]);
  });

  test("does not rotate at or below the size limit", () => {
    const fs = fakeFileSystem({ size: debugLogSizeLimit });
    sink(fs).write({ level: "debug", message: "config.load", durationMs: 1 });
    expect(fs.renames()).toEqual([]);
  });

  test("warns exactly once and writes nothing when the log cannot be opened", () => {
    const errors: string[] = [];
    const fs = fakeFileSystem({ failOn: "open" });
    const file = sink(fs, (message) => errors.push(message));

    file.write({ level: "debug", message: "config.load", durationMs: 1 });
    file.write({ level: "debug", message: "browser.create", durationMs: 2 });
    file.finish("ok", 3, true);

    expect(errors).toEqual([
      debugLogFailureMessage(path, "EACCES: permission denied, open '/data/mini-edith/debug.log'"),
    ]);
    expect(fs.lines()).toEqual([]);
  });

  test("warns once and stops writing when a write fails mid-run", () => {
    const errors: string[] = [];
    const fs = fakeFileSystem({ failOn: "write" });
    const file = sink(fs, (message) => errors.push(message));

    file.write({ level: "debug", message: "config.load", durationMs: 1 });
    file.write({ level: "debug", message: "browser.create", durationMs: 2 });
    file.finish("ok", 3, true);

    expect(errors.length).toBe(1);
    expect(errors[0]).toStartWith(`[debug] debug log unavailable (${path}):`);
    expect(fs.lines()).toEqual(["2026-08-13 09:14:02.881 7f3a9c21 --- mini-edith 9.8.7 gemini status (UTC)"]);
  });

  test("warns once when the data root cannot be created", () => {
    const errors: string[] = [];
    const fs = fakeFileSystem({ failOn: "ensureDirectory", code: "EROFS" });
    sink(fs, (message) => errors.push(message)).finish("ok", 1, true);

    expect(errors.length).toBe(1);
    expect(fs.opens()).toEqual([]);
  });

  // No operand, option value, query, or fragment may reach a file that outlives the terminal.
  test("reduces a url field to its origin and path", () => {
    const fs = fakeFileSystem();
    const file = sink(fs);

    file.write({
      level: "trace",
      message: "browser.navigate",
      fields: { url: "https://app.example.test/oauth/callback?code=secret#token=secret" },
    });

    expect(fs.lines().at(-1)).toBe(
      "2026-08-13 09:14:02.881 7f3a9c21 trace browser.navigate url=https://app.example.test/oauth/callback",
    );
  });
});

describe("nodeDebugFileSystem", () => {
  async function withLog(run: (log: string, rotated: string) => Promise<void>): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), "mini-edith-debug-"));
    try {
      await run(debugLogPath(root), join(root, rotatedDebugLogName));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  const append = (log: string) => {
    const handle = nodeDebugFileSystem.open(log);
    nodeDebugFileSystem.write(handle, "new\n");
    nodeDebugFileSystem.close(handle);
  };
  const mode = async (path: string) => (await stat(path)).mode & 0o777;

  test("creates the log owner-only", async () => {
    await withLog(async (log) => {
      append(log);
      expect(await mode(log)).toBe(0o600);
    });
  });

  test("tightens an existing log and keeps its content", async () => {
    await withLog(async (log) => {
      await writeFile(log, "old\n");
      await chmod(log, 0o644);
      append(log);
      expect(await mode(log)).toBe(0o600);
      expect(await readFile(log, "utf8")).toBe("old\nnew\n");
    });
  });

  test("tightens an existing log as it rotates it", async () => {
    await withLog(async (log, rotated) => {
      await writeFile(log, "old\n");
      await chmod(log, 0o644);
      nodeDebugFileSystem.rename(log, rotated);
      expect(await mode(rotated)).toBe(0o600);
    });
  });
});
