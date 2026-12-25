import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fchmodSync, mkdirSync, openSync, renameSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { dataDirectoryMode } from "./data-root.ts";
import { renderRecord, type DebugSink, type LogRecord } from "./debug.ts";

/**
 * The append-only file sink, as accepted in decision 009.
 *
 * Standard error is ephemeral: a failure that does not reproduce leaves nothing behind, and two mini-edith
 * processes writing one terminal are indistinguishable. This sink writes the same records to a file
 * that outlives the terminal, stamped with a per-invocation trace id so overlapping runs stay legible.
 *
 * Everything it touches outside the process is injected, and every write is synchronous: the ports it
 * is called through return no promise, buffering to an end-of-run flush would lose the log on exactly
 * the crash being debugged, and an unawaited promise would race `process.exit`.
 */

export const debugLogName = "debug.log";
/** One rotation generation, so the pair has a ~10 MiB ceiling and no timer or background work exists. */
export const rotatedDebugLogName = "debug.log.1";
/** The mode of both files; one created wider is tightened when it is opened or rotated. */
export const debugLogFileMode = 0o600;
export const debugLogSizeLimit = 5 * 1024 * 1024;
/** Every stamp is in UTC. Stated once, in the start record, rather than repeated on every line. */
export const debugLogZoneLabel = "UTC";

export interface DebugFileSystem {
  /** The file's size in bytes, or 0 when it does not exist. */
  size(path: string): number;
  ensureDirectory(path: string): void;
  rename(from: string, to: string): void;
  /** Opens for appending, so each write is one atomic syscall and concurrent runs never split a line. */
  open(path: string): number;
  write(handle: number, text: string): void;
  close(handle: number): void;
}

export const nodeDebugFileSystem: DebugFileSystem = {
  size(path) {
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  },
  ensureDirectory(path) {
    mkdirSync(path, { recursive: true, mode: dataDirectoryMode });
  },
  rename(from, to) {
    chmodSync(from, debugLogFileMode);
    renameSync(from, to);
  },
  open(path) {
    const handle = openSync(path, "a", debugLogFileMode);
    try {
      // The mode above applies only to a file this call creates.
      fchmodSync(handle, debugLogFileMode);
    } catch (error) {
      closeSync(handle);
      throw error;
    }
    return handle;
  },
  write(handle, text) {
    writeSync(handle, text);
  },
  close(handle) {
    closeSync(handle);
  },
};

export interface DebugFileOptions {
  /** The data root, resolved by `resolveDataRoot` so the layout has one implementation. */
  directory: string;
  traceId: string;
  version: string;
  /** The resolved command name alone. Never argv: an operand can be a prompt. */
  command: string;
  /** Wall clock in epoch milliseconds, distinct from the monotonic clock durations are measured with. */
  clock: () => number;
  writeError: (message: string) => void;
  fileSystem?: DebugFileSystem;
}

export function debugLogPath(directory: string): string {
  return join(directory, debugLogName);
}

/**
 * Eight hex characters: four billion values against a log holding at most a few thousand runs, short
 * enough to read off a terminal and retype. A full UUID buys nothing and cannot be eyeballed.
 */
export function createTraceId(): string {
  return randomBytes(4).toString("hex");
}

/** Written once, never repeated: a debug sink degrades to a warning rather than failing a command. */
export function debugLogFailureMessage(path: string, reason: string): string {
  return `[debug] debug log unavailable (${path}): ${reason}`;
}

/** `yyyy-mm-dd hh:mm:ss.SSS` in UTC, so lines sort by time and never shift with `TZ` or daylight saving. */
export function formatDebugTimestamp(epochMs: number): string {
  const at = new Date(epochMs);
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  const date = `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
  const time = `${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}:${pad(at.getUTCSeconds())}`;
  return `${date} ${time}.${pad(at.getUTCMilliseconds(), 3)}`;
}

export class DebugFileSink implements DebugSink {
  private readonly fs: DebugFileSystem;
  private readonly path: string;
  private handle: number | undefined;
  private failed = false;

  constructor(private readonly options: DebugFileOptions) {
    this.fs = options.fileSystem ?? nodeDebugFileSystem;
    this.path = debugLogPath(options.directory);
  }

  write(record: LogRecord): void {
    this.append(renderRecord(record));
  }

  /** `timed` is ignored: the end bracket is structural, so a file's runs stay delimited at any level. */
  finish(outcome: string, totalMs: number, _timed?: boolean): void {
    this.append(`=== ${outcome}, total: ${totalMs.toFixed(1)} ms`);
    this.close();
  }

  private append(text: string): void {
    const handle = this.open();
    if (handle === undefined) return;
    this.attempt(() => this.fs.write(handle, `${this.stamp()} ${this.options.traceId} ${text}\n`));
  }

  /**
   * Lazily, so `none` and `direct` never touch the disk and a run that records nothing leaves no file.
   * The start record is written by the open itself, so it is always the run's first line.
   */
  private open(): number | undefined {
    if (this.handle !== undefined || this.failed) return this.handle;
    const opened = this.attempt(() => {
      this.fs.ensureDirectory(this.options.directory);
      // Two processes can both decide to rotate and one loses a few lines; a debug log does not pay
      // for a lock on every run to prevent that.
      if (this.fs.size(this.path) > debugLogSizeLimit) {
        this.fs.rename(this.path, join(this.options.directory, rotatedDebugLogName));
      }
      return this.fs.open(this.path);
    });
    if (opened === undefined) return undefined;
    this.handle = opened;
    const { version, command } = this.options;
    this.attempt(() =>
      this.fs.write(
        opened,
        `${this.stamp()} ${this.options.traceId} --- mini-edith ${version} ${command} (${debugLogZoneLabel})\n`,
      ),
    );
    return this.failed ? undefined : opened;
  }

  private close(): void {
    const handle = this.handle;
    if (handle === undefined) return;
    this.handle = undefined;
    this.attempt(() => this.fs.close(handle));
  }

  /** The failure latch: the first `EACCES`, `ENOSPC`, or `EROFS` warns once and disables the sink. */
  private attempt<T>(operation: () => T): T | undefined {
    if (this.failed) return undefined;
    try {
      return operation();
    } catch (error) {
      this.failed = true;
      this.handle = undefined;
      const reason = error instanceof Error ? error.message : String(error);
      this.options.writeError(debugLogFailureMessage(this.path, reason));
      return undefined;
    }
  }

  private stamp(): string {
    return formatDebugTimestamp(this.options.clock());
  }
}
