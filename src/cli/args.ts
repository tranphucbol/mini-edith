import { parseDebugMode, parseLogLevel, type DebugMode, type LogLevel } from "@/core/debug.ts";

export type OutputMode = "table" | "json";

export interface ParsedArgs {
  area: string;
  command: string;
  positionals: string[];
  options: Record<string, string | boolean>;
  output: OutputMode;
  /** `undefined` when `--debug` was not supplied at all, so settings.debug can decide instead. */
  debug: DebugMode | undefined;
  /** `undefined` when `--debug-level` was not supplied, so settings.debugLevel can decide instead. */
  debugLevel: LogLevel | undefined;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const options: Record<string, string | boolean> = {};
  // `--debug` and `--debug-level` are equals-only: they may precede the area, so consuming the next
  // argument would make `mini-edith --debug chatgpt read` read `chatgpt` as the mode and `read` as the area.
  // `--no-search`, `--archive`, `--continue`, and `--new` are listed because they sit beside a free-text
  // operand: without this, `mini-edith chatgpt prompt --archive "how do I ..."` would read the prompt as the
  // flag's value, and bare `mini-edith chatgpt prompt --continue "what about X"` would read the prompt as the
  // conversation id instead of carrying it as text. `--continue=<id>` still yields a string, because the
  // equals form is parsed before this set is consulted.
  //
  // `--force` is listed for the same reason: `mini-edith chatgpt image --force "a red crane" --out x.png`
  // would otherwise bind the prompt as the flag's value and send nothing.
  //
  // `--confirm` is listed for the same reason: a confirmed write tests `options.confirm === true`, so a
  // bound operand would leave the confirmation unset and vanish. `--confirm=yes` still yields a string and
  // is still refused.
  //
  // `--session` is deliberately **absent**, because it takes a value: listed here,
  // `--session research "text"` would set `session: true` and let `research` join the prompt, corrupting
  // both silently. The residual trap is a forgotten name in `--session "how do I ..."`, and that is made
  // loud instead — `sessionNamePattern` refuses any name containing a space.
  const booleanOptions = new Set([
    "archive",
    "confirm",
    "continue",
    "debug",
    "debug-level",
    "force",
    "foreground",
    "help",
    "json",
    "new",
    "no-search",
    "wait",
  ]);

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    // A bare `--` ends the options: what follows is an operand even when it looks like an option, as in
    // `mini-edith chatgpt prompt -- "--watch in tsc"`.
    if (value === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (!value.startsWith("--")) {
      positionals.push(value);
      continue;
    }

    const equals = value.indexOf("=");
    if (equals !== -1) {
      assign(options, value.slice(2, equals), value.slice(equals + 1));
      continue;
    }

    const name = value.slice(2);
    if (booleanOptions.has(name)) {
      options[name] = true;
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      assign(options, name, next);
      index += 1;
    } else {
      assign(options, name, true);
    }
  }

  const [area = "help", command = "", ...rest] = positionals;
  const debug = parseDebugMode(options.debug, "--debug");
  const debugLevel = parseLogLevel(options["debug-level"], "--debug-level");
  delete options.debug;
  delete options["debug-level"];
  return {
    area,
    command,
    positionals: rest,
    options,
    output: options.json === true ? "json" : "table",
    debug,
    debugLevel,
  };
}

/**
 * Options that may be given more than once. Their values are joined with NUL, which no argument can
 * contain, so `options` keeps its one-string shape; `repeatedOption` splits them again. Every other option keeps its last value.
 */
const repeatableOptions = new Set(["file"]);
const repeatSeparator = "\0";

function assign(options: Record<string, string | boolean>, name: string, value: string | boolean): void {
  const existing = options[name];
  if (!repeatableOptions.has(name) || existing === undefined) {
    options[name] = value;
    return;
  }
  options[name] =
    typeof existing === "string" && typeof value === "string" ? `${existing}${repeatSeparator}${value}` : true;
}

/** Every value a repeatable option was given, in order; an option given without a value is refused. */
export function repeatedOption(args: ParsedArgs, name: string): string[] {
  const value = args.options[name];
  if (value === undefined) return [];
  const values = typeof value === "string" ? value.split(repeatSeparator) : [];
  if (values.length === 0 || values.some((entry) => entry.length === 0)) throw new Error(`--${name} requires a value`);
  return values;
}

export function requiredOption(args: ParsedArgs, name: string): string {
  const value = args.options[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Missing required option --${name}`);
  }
  return value;
}

export function strictStringOption(args: ParsedArgs, name: string, fallback: string): string {
  const value = args.options[name];
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`--${name} requires a value`);
  }
  return value;
}

export function validateOptions(args: ParsedArgs, allowed: readonly string[]): void {
  const allowedNames = new Set(allowed);
  const unknown = Object.keys(args.options).filter((name) => !allowedNames.has(name));
  if (unknown.length > 0) {
    throw new Error(`Unknown option(s): ${unknown.map((name) => `--${name}`).join(", ")}`);
  }
}

export function stringListOption(args: ParsedArgs, name: string, fallback?: readonly string[]): string[] | undefined {
  const value = args.options[name];
  if (value === undefined) return fallback ? [...fallback] : undefined;
  if (typeof value !== "string") throw new Error(`--${name} requires a comma-separated list`);

  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) throw new Error(`--${name} requires a comma-separated list`);
  return [...new Set(entries)];
}

export function integerOption(args: ParsedArgs, name: string, fallback: number, maximum: number): number {
  const value = args.options[name];
  if (value === undefined) return fallback;
  if (typeof value !== "string") {
    throw new Error(`--${name} must be an integer between 1 and ${maximum}`);
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new Error(`--${name} must be an integer between 1 and ${maximum}`);
  }
  return parsed;
}
