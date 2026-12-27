import { Buffer } from "node:buffer";
import { execFile } from "node:child_process";
import { createDecipheriv, createHash, pbkdf2 } from "node:crypto";
import { copyFile, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { MiniEdithError } from "@/core/errors.ts";
import { keychainPromptTimeoutMs, readKeychainPassword } from "./keychain.ts";

/**
 * Reads a session out of another Chromium-family browser's cookie jar.
 *
 * This is the only place mini-edith reads a credential store it does not own, and decision 017 records
 * why it exists at all: the identity providers in front of ChatGPT and Gemini treat an
 * automated Chromium as hostile, so signing in inside mini-edith's own profile is at best a repeated manual
 * chore and at worst impossible, and importing a session created in a browser the user drives by hand is
 * the way to one.
 *
 * Which cookies an import may carry is never inferred from the jar; it is named by a `CookieImportTarget`
 * the caller passes in. Nothing here ever returns, logs, or formats a cookie value beyond handing the
 * whole cookie to its one caller.
 */

/** A cookie in the shape `BrowserContext.addCookies` accepts. */
export interface ImportedCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Epoch seconds, or -1 for a session cookie, matching Playwright's encoding. */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict" | "Lax" | "None";
}

/** What a browser name resolves to: where its profiles live, and which Keychain item unlocks them. */
interface ChromiumBrowserSpec {
  label: string;
  /** Relative to `~/Library/Application Support`. */
  dataDirectory: string;
  keychainService: string;
}

/**
 * Every browser mini-edith can import from, each named by the Keychain item it created for itself.
 *
 * A browser absent from this table cannot be supported by pointing `--dir` at it: the safe-storage
 * password is what decrypts the jar, and only the browser that wrote the jar knows which item holds it.
 */
export const chromiumBrowsers: Readonly<Record<string, ChromiumBrowserSpec>> = {
  brave: {
    label: "Brave",
    dataDirectory: "BraveSoftware/Brave-Browser",
    keychainService: "Brave Safe Storage",
  },
  chrome: {
    label: "Google Chrome",
    dataDirectory: "Google/Chrome",
    keychainService: "Chrome Safe Storage",
  },
  edge: {
    label: "Microsoft Edge",
    dataDirectory: "Microsoft Edge",
    keychainService: "Microsoft Edge Safe Storage",
  },
  chromium: {
    label: "Chromium",
    dataDirectory: "Chromium",
    keychainService: "Chromium Safe Storage",
  },
};

export const chromiumBrowserNames = Object.keys(chromiumBrowsers);

/**
 * What one import is allowed to carry, and how it recognises a session.
 *
 * An import scoped to "whatever is in the source jar" would be a credential-exfiltration primitive
 * wearing a helpful name, so every importer states its domains here instead. The descriptor is also the
 * single spelling of "this profile is signed in": the profile listing asks it of a cookie database, the
 * command adapter asks it of the cookies it just read, and the browser asks it of the profile it just
 * wrote, all from the same two fields.
 */
export interface CookieImportTarget {
  /** How the target is named in messages, such as `ChatGPT`. */
  label: string;
  /** Registrable domains an import may carry, and nothing else. */
  domains: readonly string[];
  /** Cookie names deliberately left behind even inside those domains. */
  excluded: ReadonlySet<string>;
  /** When set, only cookies whose name starts with one of these are carried, or even decrypted. */
  names?: readonly string[];
  /** The cookie whose presence proves a session: a name prefix, and the origin that holds it. */
  session: { prefix: string; origin: string };
}

/**
 * ChatGPT, whose sign-in spans two registrable domains.
 *
 * `openai.com` is required rather than just `chatgpt.com`: the sign-in itself lives on
 * `auth.openai.com`, and a session imported without it re-prompts.
 *
 * The two excluded cookies are Cloudflare's, and both are bound to the client that obtained them —
 * `cf_clearance` to the source browser's user agent and address. Carrying one into a different browser
 * does not preserve a clearance; it presents a mismatched one, which is answered with a challenge the
 * profile would not otherwise have faced. Letting the target browser earn its own is strictly better.
 *
 * The session cookie is matched by prefix because the token exceeds the 4 KB cookie limit and is stored
 * chunked as `...session-token.0` and `.1`; an exact match finds neither.
 */
export const chatgptImportTarget: CookieImportTarget = {
  label: "ChatGPT",
  domains: ["chatgpt.com", "openai.com"],
  excluded: new Set(["cf_clearance", "_cfuvid"]),
  session: { prefix: "__Secure-next-auth.session-token", origin: "https://chatgpt.com" },
};

/**
 * Google's account session, which is what Gemini signs in with.
 *
 * `google.com` and its subdomains only: the session lives on `.google.com` and the rotation endpoint on
 * `accounts.google.com`, and nothing on `googleusercontent.com`, YouTube, or a country domain is needed
 * to talk to `gemini.google.com`. These cookies are the whole Google account rather than Gemini alone,
 * which is why `import-session` says so before it reads anything.
 *
 * `__Secure-1PSID` is matched as a prefix so its rotating companions `__Secure-1PSIDTS` and
 * `__Secure-1PSIDCC` count too; a signed-out profile carries none of the family.
 */
export const geminiImportTarget: CookieImportTarget = {
  label: "Gemini",
  domains: ["google.com"],
  excluded: new Set<string>(),
  session: { prefix: "__Secure-1PSID", origin: "https://google.com" },
};

/**
 * Perplexity's own session, and nothing of the account that signed in to it.
 *
 * Google, Apple, and single sign-on cookies live on their own domains and are never needed: Perplexity
 * issues its own session after the sign-in. Its domain also holds analytics, load-balancer, and Cloudflare
 * cookies, so the names are an allowlist rather than exclusions. The prefix also covers a token stored in
 * chunks, as ChatGPT's is.
 */
export const perplexityImportTarget: CookieImportTarget = {
  label: "Perplexity",
  domains: ["perplexity.ai"],
  excluded: new Set<string>(),
  names: ["__Secure-next-auth.session-token"],
  session: { prefix: "__Secure-next-auth.session-token", origin: "https://www.perplexity.ai" },
};

/** Chromium's key derivation on macOS, unchanged since the scheme was introduced. */
const keyDerivation = { salt: "saltysalt", iterations: 1003, keyBytes: 16 } as const;
/** The scheme prefix Chromium writes on macOS. Anything else is refused rather than guessed at. */
const supportedScheme = "v10";
/** AES-128-CBC under a fixed IV of sixteen spaces; the scheme carries no per-value IV. */
const fixedIv = Buffer.alloc(16, " ");

/**
 * From cookie database version 24, Chromium prefixes each decrypted value with a SHA-256 of the host
 * key, so a value lifted into another row fails to validate. It is not part of the cookie and must come
 * off — but only at 24 and above, because stripping it from an older jar silently truncates the token.
 */
const domainHashBytes = 32;
const firstVersionWithDomainHash = 24;

/** Chromium's `samesite` column, whose -1 means "unspecified" rather than "None". */
const sameSiteByCode: Readonly<Record<number, ImportedCookie["sameSite"]>> = {
  // Unspecified, which the browser then treats as Lax. Emitting "None" here would produce
  // `SameSite=None` without `Secure` on every unmarked cookie, and Chromium rejects that combination —
  // silently dropping the whole batch that contained it.
  [-1]: "Lax",
  0: "None",
  1: "Lax",
  2: "Strict",
};

/** The epoch offset between Chromium's 1601-based microsecond clock and Unix seconds. */
const windowsEpochOffsetSeconds = 11_644_473_600;

/** One row of the source `cookies` table, with the blob already hex-encoded by the query. */
export interface ChromiumCookieRow {
  host_key: string;
  name: string;
  path: string;
  value: string;
  encrypted_value: string;
  expires_utc: number;
  is_secure: number;
  is_httponly: number;
  samesite: number;
}

export interface ChromiumCookieJar {
  version: number;
  rows: readonly ChromiumCookieRow[];
}

/** A located profile, named both as the user knows it and as the filesystem spells it. */
export interface ChromiumProfileSource {
  browser: string;
  label: string;
  userDataDir: string;
  /** The name shown in the browser's own profile switcher, such as `Personal`. */
  profileName: string;
  /** The directory that name maps to, such as `Default`. */
  profileDirectory: string;
  cookieStore: string;
  keychainService: string;
}

export interface ChromiumProfileRequest {
  browser: string;
  /** The display name; absent means the profile the filesystem calls `Default`. */
  profileName?: string;
  /** Overrides the browser's standard location, for a non-standard install. */
  directory?: string;
}

/** Injection points, so decryption and filtering are provable without a browser or a Keychain. */
export interface ChromiumProfileDeps {
  platform?: string;
  homeDirectory?: string;
  readSafeStoragePassword?: (service: string) => Promise<string | undefined>;
  readCookieJar?: (cookieStore: string) => Promise<ChromiumCookieJar>;
}

/**
 * Only macOS.
 *
 * The refusal is not squeamishness about effort: on Linux the password may live in gnome-keyring, in
 * kwallet, or nowhere at all (Chromium falls back to the literal string `peanuts`), and on Windows
 * current Chrome wraps the key in app-bound encryption that a non-browser process is specifically meant
 * not to unwrap. Each is a separate piece of work, and guessing wrong yields a plausible-looking import
 * that produces an unusable session.
 */
export function chromiumImportSupported(platform: string = process.platform): boolean {
  return platform === "darwin";
}

export function unsupportedPlatformMessage(target: CookieImportTarget, platform: string = process.platform): string {
  return `Importing a ${target.label} session reads the browser's macOS Keychain item and is unavailable on ${platform}.`;
}

/**
 * Turns a browser name and a profile display name into the cookie store that holds them.
 *
 * The display name is the point of this function. Chromium names profile directories `Default`,
 * `Profile 1`, `Profile 2` in creation order and records the name the user chose in `Local State`;
 * nobody knows they are "Profile 2", and an import that demanded the directory would be unusable.
 */
export async function resolveChromiumProfile(
  request: ChromiumProfileRequest,
  deps: ChromiumProfileDeps = {},
): Promise<ChromiumProfileSource> {
  const spec = chromiumBrowsers[request.browser];
  if (!spec) {
    throw new Error(`Unknown browser "${request.browser}". Known browsers: ${chromiumBrowserNames.join(", ")}`);
  }
  const home = deps.homeDirectory ?? homedir();
  const userDataDir = request.directory ?? join(home, "Library", "Application Support", spec.dataDirectory);

  const profiles = await readProfileNames(userDataDir, spec.label);
  const wanted = request.profileName;
  const profileDirectory = wanted ? findProfileDirectory(profiles, wanted, spec.label) : "Default";
  const profileName = profiles.get(profileDirectory) ?? profileDirectory;

  const cookieStore = join(userDataDir, profileDirectory, "Cookies");
  if (!(await exists(cookieStore))) {
    throw new Error(
      `${spec.label} profile "${profileName}" has no cookie store at ${cookieStore}. ` +
        `Check that ${spec.label} is installed and has been run at least once.`,
    );
  }

  return {
    browser: request.browser,
    label: spec.label,
    userDataDir,
    profileName,
    profileDirectory,
    cookieStore,
    keychainService: spec.keychainService,
  };
}

/** One profile a browser holds, and whether it carries a session worth importing. */
export interface ChromiumProfileListing {
  /** The value `--from` takes. */
  browser: string;
  label: string;
  /** The value `--profile` takes. */
  profile: string;
  directory: string;
  session: boolean;
}

/**
 * Every profile mini-edith could import from, and which of them is signed in to the target.
 *
 * This reads no Keychain item and decrypts nothing, which is the entire reason it can exist as an
 * unconfirmed read: a cookie's *name* is stored in plain text and only its value is encrypted, so the
 * presence of a session is answerable without ever asking macOS to unlock anything. A user picking a
 * profile to import from should not have to authorise a decryption to find out which one to name.
 */
export async function listChromiumProfiles(
  request: { browser?: string; directory?: string } = {},
  target: CookieImportTarget,
  deps: ChromiumProfileDeps & { probeSession?: (cookieStore: string) => Promise<boolean> } = {},
): Promise<readonly ChromiumProfileListing[]> {
  if (request.browser && !chromiumBrowsers[request.browser]) {
    throw new Error(`Unknown browser "${request.browser}". Known browsers: ${chromiumBrowserNames.join(", ")}`);
  }
  if (request.directory && !request.browser) {
    throw new Error("--dir names one browser's user-data directory, so it requires --from");
  }
  const home = deps.homeDirectory ?? homedir();
  const probe = deps.probeSession ?? ((cookieStore: string) => probeSession(target, cookieStore));
  const wanted = request.browser ? [request.browser] : chromiumBrowserNames;

  const listings: ChromiumProfileListing[] = [];
  for (const browser of wanted) {
    const spec = chromiumBrowsers[browser];
    const userDataDir = request.directory ?? join(home, "Library", "Application Support", spec.dataDirectory);
    if (!(await exists(userDataDir))) {
      // Silent for a survey of every browser, because most machines have most of them missing; loud
      // when the caller named one, because then the absence is the answer to their question.
      if (!request.browser) continue;
      throw new Error(`${spec.label} is not installed at ${userDataDir}.`);
    }
    const names = await readProfileNames(userDataDir, spec.label);
    for (const directory of await profileDirectories(userDataDir, spec.label)) {
      listings.push({
        browser,
        label: spec.label,
        profile: names.get(directory) ?? directory,
        directory,
        session: await probe(join(userDataDir, directory, "Cookies")),
      });
    }
  }
  return listings;
}

/**
 * The directories that actually hold a cookie store, rather than the ones `Local State` mentions.
 *
 * The two disagree in both directions: a profile deleted from the switcher can leave its directory
 * behind, and a freshly created one is on disk before the browser rewrites `Local State`. The cookie
 * store is what an import reads, so its presence is what makes a profile real here.
 */
async function profileDirectories(userDataDir: string, label: string): Promise<string[]> {
  const entries = await readdir(userDataDir, { withFileTypes: true }).catch((error: unknown) => {
    if (permissionDenied(error)) throw new Error(permissionDeniedMessage(label, userDataDir), { cause: error });
    return [];
  });
  const directories: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (await exists(join(userDataDir, entry.name, "Cookies"))) directories.push(entry.name);
  }
  return directories.sort();
}

/**
 * Whether a cookie store holds the target's session, asked without decrypting anything.
 *
 * A missing or unreadable store answers false rather than throwing: a survey across four browsers must
 * not fail because one of them is mid-write or was never signed in to anything.
 */
async function probeSession(target: CookieImportTarget, cookieStore: string): Promise<boolean> {
  if (!(await exists(cookieStore))) return false;
  const workspace = await mkdtemp(join(tmpdir(), "mini-edith-cookie-probe-"));
  const copy = join(workspace, "Cookies");
  try {
    await copyFile(cookieStore, copy);
    await copyFile(`${cookieStore}-journal`, `${copy}-journal`).catch(() => undefined);
    // Only names and hosts are read. `length(encrypted_value) > 0` distinguishes a live session from a
    // tombstoned cookie row without ever looking at what the value contains.
    //
    // GLOB rather than LIKE: the session cookie's name begins with two underscores, and LIKE reads an
    // underscore as "any single character", so the pattern would match names this is not asking about.
    //
    // Both interpolations come from a `CookieImportTarget`, which is a module constant in this
    // repository rather than anything a caller composes from input. The host is asked for in both
    // spellings because Chromium stores a host-only cookie as `host` and a domain cookie as `.host`.
    const host = new URL(target.session.origin).hostname;
    const count = await sqlite(
      copy,
      `SELECT count(*) FROM cookies WHERE name GLOB '${target.session.prefix}*'` +
        ` AND (host_key = '${host}' OR host_key = '.${host}') AND length(encrypted_value) > 0;`,
      false,
    );
    return Number(count.trim()) > 0;
  } catch {
    return false;
  } finally {
    await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Maps profile directory to the display name `Local State` records for it. */
async function readProfileNames(userDataDir: string, label: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(userDataDir, "Local State"), "utf8"));
  } catch (error) {
    if (permissionDenied(error)) throw new Error(permissionDeniedMessage(label, userDataDir), { cause: error });
    // A browser that has never run, or a directory that is not a user-data directory at all. Either
    // way the caller's next step is the cookie-store check, which names the path it could not find.
    return names;
  }
  const cache = (parsed as { profile?: { info_cache?: Record<string, { name?: unknown }> } })?.profile?.info_cache;
  for (const [directory, entry] of Object.entries(cache ?? {})) {
    if (typeof entry?.name === "string") names.set(directory, entry.name);
  }
  return names;
}

/**
 * Whether macOS privacy protection (TCC) refused the read, rather than the file being absent.
 *
 * Browser data under `~/Library/Application Support` is readable only by an app granted Full Disk
 * Access, and the refusal arrives as EPERM even though `stat` on the same directory succeeds. Treating
 * it like a missing file reported an installed, signed-in browser as having no profiles at all.
 */
function permissionDenied(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  return code === "EPERM" || code === "EACCES";
}

function permissionDeniedMessage(label: string, userDataDir: string): string {
  return (
    `macOS denied access to ${label}'s data at ${userDataDir}. Grant Full Disk Access to the app running ` +
    "this terminal (System Settings > Privacy & Security > Full Disk Access), quit and reopen that app, " +
    "then rerun this command."
  );
}

function findProfileDirectory(profiles: Map<string, string>, wanted: string, label: string): string {
  for (const [directory, name] of profiles) {
    if (name === wanted) return directory;
  }
  const available = [...profiles.values()].map((name) => `"${name}"`).join(", ");
  throw new Error(
    available
      ? `${label} has no profile named "${wanted}". Available profiles: ${available}`
      : `${label} has no readable profiles. Check that it is installed and has been run at least once.`,
  );
}

/**
 * Every cookie of the target's the source profile holds, decrypted.
 *
 * Decryption failure is fatal rather than skipped. A session is all-or-nothing: importing the cookies
 * that happened to decrypt produces a profile that looks imported, reports a session cookie, and then
 * fails on the first request for a reason nothing recorded.
 */
export async function readImportableCookies(
  source: ChromiumProfileSource,
  target: CookieImportTarget,
  deps: ChromiumProfileDeps = {},
): Promise<readonly ImportedCookie[]> {
  const platform = deps.platform ?? process.platform;
  if (!chromiumImportSupported(platform)) throw new Error(unsupportedPlatformMessage(target, platform));

  const readPassword =
    deps.readSafeStoragePassword ?? ((service: string) => readKeychainPassword(service, keychainPromptTimeoutMs));
  const password = await readPassword(source.keychainService);
  if (!password) {
    throw new Error(
      `Could not read the "${source.keychainService}" Keychain item. ` +
        `macOS asks for your login password the first time; rerun, enter it within ` +
        `${keychainPromptTimeoutMs / 1000} seconds, and choose Allow or Always Allow.`,
    );
  }

  const jar = await (deps.readCookieJar ?? readCookieJar)(source.cookieStore);
  const key = await deriveKey(password);
  const importable = jar.rows.filter((row) => isImportable(target, row.host_key, row.name));

  return importable.map((row) => toCookie(row, key, jar.version));
}

function hostBelongsToTarget(target: CookieImportTarget, hostKey: string): boolean {
  const host = hostKey.startsWith(".") ? hostKey.slice(1) : hostKey;
  return target.domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** Whether a row belongs to the target and is not one of the cookies deliberately left behind. */
function isImportable(target: CookieImportTarget, hostKey: string, name: string): boolean {
  if (target.excluded.has(name)) return false;
  if (target.names && !target.names.some((prefix) => name.startsWith(prefix))) return false;
  return hostBelongsToTarget(target, hostKey);
}

/**
 * Cookies an import must drop before writing, including names the import itself will not carry.
 *
 * `addCookies` merges. A previous Playwright session's `cf_clearance` therefore survives a second
 * import, and Cloudflare answers the mismatched leftover with the interstitial the exclusion of
 * source `cf_clearance` was meant to avoid. Clearing the target's domains first, then writing, is
 * what makes re-running the command actually replace the session. Other origins are left alone.
 */
export function cookiesToClearForImport<T extends { domain: string }>(
  target: CookieImportTarget,
  cookies: readonly T[],
): readonly T[] {
  return cookies.filter((cookie) => hostBelongsToTarget(target, cookie.domain));
}

/** The cookie jar operations an import needs, satisfied by Playwright's `BrowserContext`. */
export interface ImportableCookieJar<T extends StoredCookie = ImportedCookie> {
  cookies(): Promise<readonly T[]>;
  clearCookies(filter: { name: string; domain: string; path: string }): Promise<void>;
  addCookies(cookies: readonly (T | ImportedCookie)[]): Promise<void>;
}

interface StoredCookie {
  name: string;
  domain: string;
  path: string;
  value?: string;
}

/**
 * Drops every cookie on the target's domains, then writes the imported set.
 *
 * Clearing first means a failed write would leave the profile signed out, so what was there is put back and
 * read again. Neither error carries a cause, because Playwright quotes a cookie it refuses, value included.
 */
export async function replaceImportedCookies<T extends StoredCookie>(
  jar: ImportableCookieJar<T>,
  target: CookieImportTarget,
  cookies: readonly ImportedCookie[],
): Promise<void> {
  const stale = [...cookiesToClearForImport(target, await jar.cookies())];
  try {
    await clearFrom(jar, stale);
    await jar.addCookies([...cookies]);
    // Chromium can drop a cookie it was given without a word, which would leave no session at all.
    if (holdsSession(target, cookies) && !holdsSession(target, await jar.cookies())) throw new Error("dropped");
  } catch {
    const refused = `The imported ${target.label} cookies could not be written.`;
    if (await restored(jar, target, stale)) {
      throw new MiniEdithError("UPSTREAM_ERROR", `${refused} The profile was put back as it was before the import.`);
    }
    throw new MiniEdithError(
      "UPSTREAM_ERROR",
      `${refused} The earlier ${target.label} sign-in could not be put back either, so sign in again.`,
    );
  }
}

function holdsSession(target: CookieImportTarget, cookies: readonly StoredCookie[]): boolean {
  return cookiesToClearForImport(target, cookies).some((cookie) => cookie.name.startsWith(target.session.prefix));
}

async function clearFrom(jar: Pick<ImportableCookieJar, "clearCookies">, cookies: readonly StoredCookie[]) {
  for (const { name, domain, path } of cookies) await jar.clearCookies({ name, domain, path });
}

/** Puts `earlier` back in place of whatever a failed import left, and reads the jar to know that it is there. */
async function restored<T extends StoredCookie>(
  jar: ImportableCookieJar<T>,
  target: CookieImportTarget,
  earlier: readonly T[],
): Promise<boolean> {
  try {
    await clearFrom(jar, cookiesToClearForImport(target, await jar.cookies()));
    if (earlier.length > 0) await jar.addCookies(earlier);
    const now = cookiesToClearForImport(target, await jar.cookies());
    return earlier.every((cookie) =>
      now.some(
        (entry) =>
          entry.name === cookie.name &&
          entry.domain === cookie.domain &&
          entry.path === cookie.path &&
          entry.value === cookie.value,
      ),
    );
  } catch {
    return false;
  }
}

/**
 * The names of the target's session cookies among these, sorted, and never their values.
 *
 * One definition, asked on both sides of an import: the command adapter asks it of what it read out of
 * the source jar, so a signed-out profile is refused before anything is written, and the browser asks it
 * of what the profile holds afterwards, so the report says what actually landed. An empty value is not a
 * session — Chromium keeps the row of a cookie it has cleared.
 *
 * Scoping to the session origin is the caller's job, because only the caller knows whether it is holding
 * a whole cookie jar or the answer to `context.cookies(target.session.origin)`.
 */
export function sessionCookieNames(
  target: CookieImportTarget,
  cookies: readonly { name: string; value: string }[],
): readonly string[] {
  return cookies
    .filter((cookie) => cookie.name.startsWith(target.session.prefix) && cookie.value.length > 0)
    .map((cookie) => cookie.name)
    .sort();
}

function toCookie(row: ChromiumCookieRow, key: Buffer, version: number): ImportedCookie {
  return {
    name: row.name,
    value: row.value || decryptValue(row, key, version),
    domain: row.host_key,
    path: row.path,
    // Chromium writes 0 for a session cookie, which Playwright spells -1.
    expires: row.expires_utc ? row.expires_utc / 1_000_000 - windowsEpochOffsetSeconds : -1,
    httpOnly: row.is_httponly !== 0,
    secure: row.is_secure !== 0,
    sameSite: sameSiteByCode[row.samesite] ?? "Lax",
  };
}

/**
 * Decrypts one `v10` value, refusing any other scheme by name.
 *
 * Loud refusal is the point. Chromium's cookie encryption has changed twice recently — app-bound
 * encryption on Windows, and the domain-hash prefix here — and a decryptor that treats an unrecognised
 * scheme as best-effort imports bytes that are not the token while reporting success.
 */
function decryptValue(row: ChromiumCookieRow, key: Buffer, version: number): string {
  const where = `${row.host_key} ${row.name}`;
  const blob = Buffer.from(row.encrypted_value, "hex");
  if (blob.length === 0) return "";

  const scheme = blob.subarray(0, 3).toString("latin1");
  if (scheme !== supportedScheme) {
    throw new Error(
      `Cookie ${where} uses unsupported encryption scheme "${scheme}". ` +
        `mini-edith only reads "${supportedScheme}"; the browser's cookie format has changed.`,
    );
  }

  const body = blob.subarray(3);
  // AES-CBC decrypts any block-aligned input to something. Every check below exists because none of
  // them is optional: without them a wrong key yields plausible bytes and a silently broken session.
  if (body.length === 0 || body.length % 16 !== 0) {
    throw new Error(`Cookie ${where} could not be decrypted with the browser's Keychain key.`);
  }

  const decipher = createDecipheriv("aes-128-cbc", key, fixedIv);
  // Manual, so a bad pad is reported as a failed decryption rather than as a Node cipher error whose
  // message is free to quote the bytes it choked on.
  decipher.setAutoPadding(false);
  const padded = Buffer.concat([decipher.update(body), decipher.final()]);
  const plain = stripPadding(padded);
  if (!plain) throw new Error(`Cookie ${where} could not be decrypted with the browser's Keychain key.`);

  if (version < firstVersionWithDomainHash) return plain.toString("utf8");
  // The prefix is the format's own integrity check: Chromium binds a value to its host by prefixing
  // SHA-256 of the host key, so a mismatch proves the plaintext is not this cookie's. Verifying it
  // rather than merely removing it is what turns a wrong key from garbage into a refusal.
  const expected = createHash("sha256").update(row.host_key).digest();
  if (plain.length < domainHashBytes || !expected.equals(plain.subarray(0, domainHashBytes))) {
    throw new Error(`Cookie ${where} could not be decrypted with the browser's Keychain key.`);
  }
  return plain.subarray(domainHashBytes).toString("utf8");
}

/** Strict PKCS#7: every pad byte must carry the pad length, or the plaintext is not plaintext. */
function stripPadding(padded: Buffer): Buffer | undefined {
  const pad = padded[padded.length - 1] ?? 0;
  if (pad < 1 || pad > 16 || pad > padded.length) return undefined;
  for (let index = padded.length - pad; index < padded.length; index += 1) {
    if (padded[index] !== pad) return undefined;
  }
  return padded.subarray(0, padded.length - pad);
}

function deriveKey(password: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    pbkdf2(password, keyDerivation.salt, keyDerivation.iterations, keyDerivation.keyBytes, "sha1", (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

/**
 * An opaque token that changes whenever the named cookie on `domain` is replaced on disk, or undefined
 * when the store or the cookie is absent.
 *
 * The ciphertext stands in for the value, which is never decrypted: `v10` uses a fixed IV, so the same
 * value always encrypts to the same bytes and a new value to different ones. That is all a caller
 * waiting for a browser to write a fresh cookie needs, without the Keychain read a decryption would cost.
 */
export async function cookieFingerprint(
  cookieStore: string,
  name: string,
  domain: string,
): Promise<string | undefined> {
  if (!(await exists(cookieStore))) return undefined;
  const { rows } = await readCookieJar(cookieStore);
  const row = rows.find(
    (candidate) =>
      candidate.name === name && (candidate.host_key === domain || candidate.host_key.endsWith(`.${domain}`)),
  );
  if (!row) return undefined;
  return `${row.value}:${row.encrypted_value}`;
}

/**
 * Reads the cookie table through `/usr/bin/sqlite3`, against a copy.
 *
 * A copy because the source browser may be running and holding the database; a subprocess rather than a
 * library because macOS ships `sqlite3` and the alternatives do not survive both runtimes — `node:sqlite`
 * is experimental under Node and absent under Bun, which is what `bun test` runs. This matches how
 * `keychain.ts` reaches `/usr/bin/security`: a platform binary, no shell, on a platform already required.
 *
 * `hex()` keeps the blob out of JSON, which has no way to spell one.
 */
async function readCookieJar(cookieStore: string): Promise<ChromiumCookieJar> {
  const workspace = await mkdtemp(join(tmpdir(), "mini-edith-cookie-import-"));
  const copy = join(workspace, "Cookies");
  try {
    await copyFile(cookieStore, copy);
    // The rollback journal carries commits the main file has not absorbed; without it a copy taken
    // while the browser is writing can read a stale row.
    await copyFile(`${cookieStore}-journal`, `${copy}-journal`).catch(() => undefined);

    const version = Number(await sqlite(copy, "SELECT value FROM meta WHERE key = 'version';", false));
    if (!Number.isInteger(version) || version <= 0) {
      throw new Error(`${cookieStore} is not a readable Chromium cookie database.`);
    }
    const json = await sqlite(
      copy,
      "SELECT host_key, name, path, value, hex(encrypted_value) AS encrypted_value," +
        " expires_utc, is_secure, is_httponly, samesite FROM cookies;",
      true,
    );
    const rows = json.trim() ? (JSON.parse(json) as ChromiumCookieRow[]) : [];
    return { version, rows };
  } finally {
    // The copy holds ciphertext, not plaintext, but it is still the user's cookie jar sitting in a
    // world-readable temporary root, so it does not outlive the read.
    await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
  }
}

function sqlite(database: string, sql: string, json: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = json ? ["-json", database, sql] : [database, sql];
    const child = execFile("/usr/bin/sqlite3", args, { maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`Reading the browser cookie database failed: ${String(stderr).trim() || error.message}`));
        return;
      }
      resolve(stdout);
    });
    child.stdin?.end();
  });
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
