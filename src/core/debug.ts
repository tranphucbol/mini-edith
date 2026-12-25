/**
 * The debug channel, on two independent axes: a mode naming where records go, and a level naming how
 * much is recorded. See docs/decisions/009_debug_channel_modes_and_records.md.
 *
 * Everything a call site can record arrives as one `LogRecord` through one `Logger.log`, so there is
 * one filter, one formatter per sink, and one place the secrecy rule applies. A timing is a record
 * whose `message` is the action and whose `durationMs` is set.
 */

/** Where records go. `--debug` with no value is `direct`; `none` is what suppresses a settings default. */
export const debugModes = ["none", "direct", "file", "both"] as const;
export type DebugMode = (typeof debugModes)[number];

/** How much is recorded, least to most. A record is emitted when its level is at or below the setting. */
export const logLevels = ["error", "warn", "info", "debug", "trace"] as const;
export type LogLevel = (typeof logLevels)[number];

/** Timing records are emitted at `debug`, and `debug` is the default, which is what `--debug` prints. */
export const defaultLogLevel: LogLevel = "debug";

/** Field values are primitives, so nothing structured can be stringified into a record by accident. */
export type LogFieldValue = string | number | boolean;
export type LogFields = Record<string, LogFieldValue>;

export interface LogRecord {
  level: LogLevel;
  /** A static string. Never interpolated; the ESLint guard in eslint.config.js enforces it. */
  message: string;
  /** Sanitized before rendering. A `url` field is always reduced by `debugLocation`. */
  fields?: LogFields;
  /** Present on a timing record, absent otherwise. */
  durationMs?: number;
}

export interface Logger {
  log(record: LogRecord): void;
}

/**
 * One destination. `write` receives records the level already admitted; `finish` is the run's end
 * bracket and runs whatever the level is, because a file whose runs are not bracketed cannot be read.
 */
export interface DebugSink {
  write(record: LogRecord): void;
  /** `timed` is false when the level suppresses timing records, so a total is a timing like any other. */
  finish(outcome: string, totalMs: number, timed: boolean): void;
}

/** The outcomes an end record names. A run either produced its output or threw. */
export const successOutcome = "ok";
export const failureOutcome = "failed";

/**
 * The reason a run failed, as a field value: the error's first line, with every URL in it reduced to
 * origin and path.
 *
 * Without it a file sink recorded only `failed`, and the one case the file exists for — a failure the
 * user already saw and cannot reproduce — kept no trace of what it said. The first line is what mini-edith
 * prints to the user anyway; URLs are reduced because a transport error can quote the request it was
 * refused on, and `maxFieldLength` bounds whatever remains.
 */
export function failureReason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const firstLine = text.split("\n", 1)[0] ?? "";
  return firstLine.replace(/https?:\/\/[^\s"'<>)]+/g, (url) => debugLocation(url));
}

/** What a location reports as when it cannot be parsed, or when a page is already gone. */
export const unknownLocation = "unknown";

/** Longer field values are truncated, so no single record can carry a payload to a sink. */
export const maxFieldLength = 120;

const quoted = (values: readonly string[]): string => values.map((value) => `"${value}"`).join(", ");

/**
 * A boolean cannot say which mode it means, so `true` and `false` are refused. The mode to write instead
 * is reported by name rather than by type, because a settings file carrying a boolean fails every
 * command until it is edited and the message is the only thing standing between that and a support
 * question.
 */
export function debugModeReplacement(value: unknown): DebugMode | undefined {
  if (value === true || value === "true") return "direct";
  if (value === false || value === "false") return "none";
  return undefined;
}

export function debugModeMessage(subject: string, value: unknown): string {
  const replacement = debugModeReplacement(value);
  const suffix = replacement === undefined ? "" : ` (was ${String(value)} — use "${replacement}")`;
  return `${subject} must be one of ${quoted(debugModes)}${suffix}`;
}

export function logLevelMessage(subject: string): string {
  return `${subject} must be one of ${quoted(logLevels)}`;
}

/** `true` is a bare `--debug`, which is `direct`. Every other non-mode value aborts, naming the four. */
export function parseDebugMode(value: unknown, subject: string): DebugMode | undefined {
  if (value === undefined) return undefined;
  if (value === true) return "direct";
  if (typeof value === "string" && (debugModes as readonly string[]).includes(value)) return value as DebugMode;
  throw new Error(debugModeMessage(subject, value));
}

/** `--debug-level` is equals-only, so a bare `--debug-level` arrives as `true` and aborts. */
export function parseLogLevel(value: unknown, subject: string): LogLevel | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && (logLevels as readonly string[]).includes(value)) return value as LogLevel;
  throw new Error(logLevelMessage(subject));
}

export function allowsLevel(configured: LogLevel, level: LogLevel): boolean {
  return logLevels.indexOf(level) <= logLevels.indexOf(configured);
}

/**
 * The one rendering of a record, decorated differently by each sink. A level other than `debug` names
 * itself, so a warning is legible among timings; `debug` names nothing, which keeps an
 * ordinary timing line short.
 */
export function renderRecord(record: LogRecord): string {
  const level = record.level === "debug" ? "" : `${record.level} `;
  const body = `${level}${record.message}${renderFields(record.fields)}`;
  return record.durationMs === undefined ? body : `${body}: ${record.durationMs.toFixed(1)} ms`;
}

function renderFields(fields: LogFields | undefined): string {
  if (!fields) return "";
  let text = "";
  for (const [key, value] of Object.entries(fields)) text += ` ${key}=${renderFieldValue(key, value)}`;
  return text;
}

/**
 * A field named for a URL is reduced to its origin and path whatever the call site passed, every value
 * is flattened onto one line, and a long one is truncated. The file outlives the terminal, so the rule
 * that kept a credential out of a timing label is enforced here rather than remembered at each site.
 */
export function renderFieldValue(key: string, value: LogFieldValue): string {
  if (typeof value !== "string") return String(value);
  const reduced = key === "url" || key.endsWith("Url") ? debugLocation(value) : value;
  const flattened = reduced.replace(/\p{C}/gu, " ").trim();
  return flattened.length > maxFieldLength ? `${flattened.slice(0, maxFieldLength)}...` : flattened;
}

/** The ephemeral sink: the `[debug]` prefix marks a line as diagnostic rather than command output. */
export function standardErrorSink(writeError: (message: string) => void): DebugSink {
  return {
    write(record) {
      writeError(`[debug] ${renderRecord(record)}`);
    },
    finish(_outcome, totalMs, timed) {
      if (timed) writeError(`[debug] total: ${totalMs.toFixed(1)} ms`);
    },
  };
}

/**
 * Fans one record out to every configured sink, filtered once by level. Constructed per invocation and
 * never held in a module: `bun test` runs files concurrently, and a global logger would make debug
 * behavior order-dependent.
 */
export class DebugTimer implements Logger {
  private readonly startedAt: number;

  constructor(
    private readonly sinks: readonly DebugSink[],
    private readonly now: () => number = () => performance.now(),
    startedAt?: number,
    private readonly level: LogLevel = defaultLogLevel,
  ) {
    this.startedAt = startedAt ?? this.now();
  }

  log(record: LogRecord): void {
    if (!allowsLevel(this.level, record.level)) return;
    for (const sink of this.sinks) sink.write(record);
  }

  async measure<T>(action: string, operation: () => Promise<T>): Promise<T> {
    const startedAt = this.now();
    try {
      return await operation();
    } finally {
      logTiming(this, action, this.now() - startedAt);
    }
  }

  measureSync<T>(action: string, operation: () => T): T {
    const startedAt = this.now();
    try {
      return operation();
    } finally {
      logTiming(this, action, this.now() - startedAt);
    }
  }

  /** The outcome is captured by the caller, because the `finally` that ends a run cannot see it. */
  finish(outcome: string = successOutcome): void {
    const totalMs = this.now() - this.startedAt;
    const timed = allowsLevel(this.level, "debug");
    for (const sink of this.sinks) sink.finish(outcome, totalMs, timed);
  }
}

/**
 * The one way a completed action's duration becomes a record. Labels are built by the handful of
 * helpers below and by the transports' own `${service}.response` forms, all of which are pinned by the
 * secrecy invariants; a general call site records a static message and puts its data in `fields`.
 */
export function logTiming(logger: Logger | undefined, action: string, durationMs: number): void {
  logger?.log({ level: "debug", message: action, durationMs });
}

export async function measureAction<T>(
  action: string,
  logger: Logger | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  if (!logger) return operation();

  const startedAt = performance.now();
  try {
    return await operation();
  } finally {
    logTiming(logger, action, performance.now() - startedAt);
  }
}

/**
 * The diagnostic form of a location: origin and path, never the query or fragment. A sign-in URL
 * can carry a login hint, a state value, the authorization code, or the token fragment that the
 * secrecy invariants keep out of every diagnostic channel, so the parts that can hold a credential
 * are dropped here rather than remembered at each call site. A non-HTTP location reports its scheme
 * alone, which names `about:blank` without inventing an origin for it.
 */
export function debugLocation(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return unknownLocation;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return parsed.protocol;
  return `${parsed.origin}${parsed.pathname}`;
}
