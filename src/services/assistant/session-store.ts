import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { Logger } from "@/core/debug.ts";

/**
 * Remembers which conversation each named session last answered in, across daemon restarts.
 *
 * A name that evaporates when the daemon stops is not worth naming, which is the whole reason this file
 * exists rather than the single in-memory field it replaces. Only the daemon writes it, and the daemon
 * already holds the ChatGPT profile lock, so this takes no lock of its own; the write is still atomic so
 * a reader started mid-write never sees a torn record. See
 * docs/decisions/014_chatgpt_conversation_reads_and_named_sessions.md.
 *
 * Shared by the ChatGPT, Gemini, and Perplexity daemons, which differ only in the file's path and the area named in a
 * warning.
 */

/** The session names every assistant daemon accepts; see `parseSessionName` in each protocol. */
export const sessionNamePattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Owner-only, matching the credential stores. Conversation ids are account content: one is enough to
 * read a whole thread back through `mini-edith chatgpt read`.
 */
export const sessionsFileMode = 0o600;

/** Bumped if the file's meaning changes; an unrecognized version is read as no bindings at all. */
export const sessionsFileVersion = 1;

export interface NamedSessionStoreOptions {
  path: string;
  logger?: Logger;
  /** The area named in the corrupt-file warning. */
  area: keyof typeof unreadableMessages;
}

const unreadableMessages = {
  chatgpt: "chatgpt.sessions file could not be read",
  gemini: "gemini.sessions file could not be read",
  perplexity: "perplexity.sessions file could not be read",
} as const;

/**
 * Reads and writes the whole map at once.
 *
 * Whole-file rather than per-key, because the daemon holds the authoritative copy in memory and writes
 * after each turn: a partial update would only be able to disagree with what the daemon already thinks.
 */
export class NamedSessionStore {
  constructor(private readonly options: NamedSessionStoreOptions) {}

  get path(): string {
    return this.options.path;
  }

  /**
   * The persisted bindings, or none at all.
   *
   * A corrupt, truncated, or unreadable file is logged and read as empty rather than thrown. Losing a
   * binding costs one `--session <name> --new`; refusing to start costs the whole daemon, and the
   * daemon is what holds the signed-in browser.
   */
  async load(): Promise<Map<string, string>> {
    let raw: string;
    try {
      raw = await readFile(this.options.path, "utf8");
    } catch {
      // A first run has no file, which is the ordinary case and not worth a warning.
      return new Map();
    }
    try {
      return parseSessions(raw);
    } catch (error) {
      this.options.logger?.log({
        level: "warn",
        message: unreadableMessages[this.options.area],
        fields: { reason: error instanceof Error ? error.message : String(error) },
      });
      return new Map();
    }
  }

  /** Replaces the file atomically. Failure is surfaced, so the daemon can log it once against the turn. */
  async save(sessions: ReadonlyMap<string, string>): Promise<void> {
    const body = `${JSON.stringify(
      { version: sessionsFileVersion, sessions: Object.fromEntries([...sessions].sort()) },
      undefined,
      2,
    )}\n`;
    await mkdir(dirname(this.options.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.options.path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      const handle = await open(temporary, "wx", sessionsFileMode);
      try {
        await handle.writeFile(body);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, this.options.path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

/**
 * Reads the file's bindings, dropping any entry that could not be one.
 *
 * Titles are deliberately not stored. ChatGPT retitles a thread from its own contents after the first
 * turn, so a persisted title goes stale with nothing to say it has; `mini-edith chatgpt sessions` reads
 * current titles from the conversation list instead.
 */
function parseSessions(raw: string): Map<string, string> {
  const body: unknown = JSON.parse(raw);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("the file does not hold a session map");
  }
  const record = body as { version?: unknown; sessions?: unknown };
  if (record.version !== sessionsFileVersion) {
    throw new Error(`unrecognized session file version ${String(record.version)}`);
  }
  const sessions = record.sessions;
  if (typeof sessions !== "object" || sessions === null || Array.isArray(sessions)) {
    throw new Error('"sessions" does not hold a name-to-conversation map');
  }
  const parsed = new Map<string, string>();
  for (const [name, conversation] of Object.entries(sessions as Record<string, unknown>)) {
    // A name the pattern refuses could never be typed on the command line, so a binding under one is
    // unreachable rather than merely odd, and keeping it would make `sessions` list a phantom.
    if (!sessionNamePattern.test(name)) continue;
    if (typeof conversation !== "string" || conversation === "") continue;
    parsed.set(name, conversation);
  }
  return parsed;
}
