import { allowsLevel, renderRecord, type Logger, type LogLevel } from "@/core/debug.ts";

/** The records a daemon writes to its own log whatever `--debug` says: what happened, not how long it took. */
const daemonLogLevel: LogLevel = "info";

/**
 * The daemon's log, written to `chatgpt.log` through the lines `serve --foreground` prints.
 *
 * A detached daemon is started without `--debug`, so its log would otherwise hold only the startup
 * lines, and a prompt that hung or failed would leave no trace at all. Info, warnings, and errors are always written,
 * timestamped because the file spans the daemon's whole life; timings stay behind `--debug`. Every record
 * still reaches `base` unchanged, so `--debug` keeps its own sinks and levels.
 */
export function daemonLogger(
  writeLine: (message: string) => void,
  base?: Logger,
  now: () => Date = () => new Date(),
): Logger {
  return {
    log(record) {
      base?.log(record);
      if (record.durationMs !== undefined || !allowsLevel(daemonLogLevel, record.level)) return;
      writeLine(`${now().toISOString()} ${renderRecord(record)}`);
    },
  };
}
