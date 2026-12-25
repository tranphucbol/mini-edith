import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { debugModeMessage, debugModes, logLevelMessage, logLevels, type DebugMode, type LogLevel } from "./debug.ts";

/**
 * Reads the optional user settings file, as accepted in decision 004.
 *
 * Settings is a deliberately smaller surface than `Config`: it holds no data root or credential. A missing
 * file is silent defaults; a present-but-malformed file aborts loudly, naming both the resolved file path
 * and the offending key, so a typo is never applied silently.
 */

/**
 * The browser that opens the persistent profiles. Exactly one of the two keys may be present: a Playwright
 * channel name, or an absolute path to a Chromium-family binary. Absent, mini-edith launches the Chromium
 * Playwright provisions, which is what decision 008 measured and what the README installs.
 * See docs/decisions/010_configured_browser_binary.md.
 */
export interface BrowserSettings {
  executablePath?: string;
  channel?: string;
}

/**
 * The Chromium-family channels Playwright can launch. Firefox and WebKit are absent by construction:
 * the launcher is `chromium.launchPersistentContext`, so a channel outside this family could only fail
 * at launch, long after the settings file could name the offending key.
 */
export const browserChannels = [
  "chromium",
  "chrome",
  "chrome-beta",
  "chrome-dev",
  "chrome-canary",
  "msedge",
  "msedge-beta",
  "msedge-dev",
  "msedge-canary",
] as const;

export interface Settings {
  /** Where debug records go without passing `--debug`. Defaults to "none". */
  debug: DebugMode;
  /** How much is recorded, on whichever sink the mode selects. Defaults to "debug". */
  debugLevel?: LogLevel;
  /** The browser binary opening the profiles; absent means the Chromium Playwright provisions. */
  browser?: BrowserSettings;
  /** False stops mini-edith naming itself in the requests it sends; absent means on (decision 022). */
  fingerprint?: boolean;
}

export interface SettingsFileSystem {
  exists(path: string): boolean;
  readFile(path: string): string;
}

export const nodeSettingsFileSystem: SettingsFileSystem = {
  exists(path) {
    return existsSync(path);
  },
  readFile(path) {
    return readFileSync(path, "utf8");
  },
};

/** Every top-level key a settings file may hold. */
export const knownSettingsKeys: ReadonlySet<string> = new Set(["debug", "debugLevel", "browser", "fingerprint"]);

/**
 * Resolves the settings path, highest precedence first: `MINI_EDITH_CONFIG` used as the path itself,
 * `$XDG_CONFIG_HOME/mini-edith.jsonc`, then `~/.config/mini-edith.jsonc`. A blank value is ignored.
 */
export function resolveSettingsPath(env: NodeJS.ProcessEnv = process.env, homeDirectory: string = homedir()): string {
  const explicit = env.MINI_EDITH_CONFIG?.trim();
  if (explicit) return resolve(explicit);
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return resolve(xdg, "mini-edith.jsonc");
  return resolve(homeDirectory, ".config", "mini-edith.jsonc");
}

export function loadSettings(
  env: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = homedir(),
  fs: SettingsFileSystem = nodeSettingsFileSystem,
): Settings {
  const path = resolveSettingsPath(env, homeDirectory);
  if (!fs.exists(path)) return { debug: "none" };

  const parsed = parseJsonc(fs.readFile(path), path);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path}: expected a JSON object`);
  }

  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!knownSettingsKeys.has(key)) throw new Error(`${path}: unknown key "${key}"`);
  }

  // `debugModeMessage` answers a boolean by naming the mode to write instead, because this file is read by
  // every command: a message that only reports a type error turns a one-line edit into a support question.
  let debug: DebugMode = "none";
  if ("debug" in record) {
    const value = record.debug;
    if (typeof value !== "string" || !(debugModes as readonly string[]).includes(value)) {
      throw new Error(`${path}: ${debugModeMessage('"debug"', value)}`);
    }
    debug = value as DebugMode;
  }

  let debugLevel: LogLevel | undefined;
  if ("debugLevel" in record) {
    const value = record.debugLevel;
    if (typeof value !== "string" || !(logLevels as readonly string[]).includes(value)) {
      throw new Error(`${path}: ${logLevelMessage('"debugLevel"')}`);
    }
    debugLevel = value as LogLevel;
  }

  const browser = "browser" in record ? readBrowser(record.browser, path, homeDirectory, fs) : undefined;
  let fingerprint: boolean | undefined;
  if ("fingerprint" in record) {
    if (typeof record.fingerprint !== "boolean") throw new Error(`${path}: "fingerprint" must be true or false`);
    fingerprint = record.fingerprint;
  }

  return { debug, debugLevel, browser, fingerprint };
}

/**
 * The two keys are mutually exclusive rather than ordered by precedence. Playwright resolves a channel
 * only when no executable is given, so accepting both would silently ignore whichever key the user
 * expected to win; naming the conflict here costs one launch nobody has to debug.
 */
function readBrowser(
  value: unknown,
  path: string,
  homeDirectory: string,
  fs: SettingsFileSystem,
): BrowserSettings | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${path}: "browser" must be an object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "executablePath" && key !== "channel") {
      throw new Error(`${path}: "browser" has unknown key "${key}"`);
    }
  }
  if ("executablePath" in record && "channel" in record) {
    throw new Error(`${path}: "browser" must set either "executablePath" or "channel", not both`);
  }

  if ("channel" in record) {
    const channel = record.channel;
    if (typeof channel !== "string" || !(browserChannels as readonly string[]).includes(channel)) {
      throw new Error(`${path}: "browser.channel" must be one of: ${browserChannels.join(", ")}`);
    }
    return { channel };
  }

  if (!("executablePath" in record)) return undefined;
  const executable = record.executablePath;
  if (typeof executable !== "string" || executable.trim().length === 0) {
    throw new Error(`${path}: "browser.executablePath" must be a non-empty string`);
  }
  const resolved = resolveSettingsRelativePath(executable.trim(), path, homeDirectory);
  // A macOS application bundle is a directory, so it passes an existence check and then fails inside
  // Playwright with a message that names neither this file nor this key.
  if (resolved.endsWith(".app")) {
    throw new Error(
      `${path}: "browser.executablePath" must name the binary inside the bundle, as ${resolved}/Contents/MacOS/<name>`,
    );
  }
  if (!fs.exists(resolved)) {
    throw new Error(`${path}: "browser.executablePath" path does not exist: ${resolved}`);
  }
  return { executablePath: resolved };
}

/** `~`, absolute, or relative to the settings file's own directory. Used by `browser.executablePath`. */
function resolveSettingsRelativePath(value: string, settingsPath: string, homeDirectory: string): string {
  if (value === "~" || value.startsWith("~/")) {
    const expanded = join(homeDirectory, value.slice(1));
    return resolve(expanded);
  }
  if (isAbsolute(value)) return resolve(value);
  return resolve(dirname(settingsPath), value);
}

/**
 * Strips `//` and `/* *\/` comments and trailing commas before `}`/`]`, then feeds the result to
 * `JSON.parse`. Exported only so the stripper can be unit tested in isolation.
 */
export function parseJsonc(text: string, path: string): unknown {
  let withoutComments = "";
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];

    if (inLineComment) {
      if (char === "\n") {
        inLineComment = false;
        withoutComments += char;
      }
      continue;
    }

    if (inBlockComment) {
      if (char === "*" && next === "/") {
        inBlockComment = false;
        index += 1;
      }
      continue;
    }

    if (inString) {
      withoutComments += char;
      if (char === "\\") {
        // Preserve the escaped character verbatim so an escaped quote never ends the string early.
        if (next !== undefined) {
          withoutComments += next;
          index += 1;
        }
        continue;
      }
      if (char === '"') inString = false;
      continue;
    }

    if (char === '"') {
      inString = true;
      withoutComments += char;
      continue;
    }

    if (char === "/" && next === "/") {
      inLineComment = true;
      index += 1;
      continue;
    }

    if (char === "/" && next === "*") {
      inBlockComment = true;
      index += 1;
      continue;
    }

    withoutComments += char;
  }

  const withoutTrailingCommas = withoutComments.replace(/,(\s*[}\]])/g, "$1");

  try {
    return JSON.parse(withoutTrailingCommas);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${path}: invalid JSON after removing comments: ${message}`, { cause: error });
  }
}
