import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chatgptImportTarget,
  chromiumImportSupported,
  cookieFingerprint,
  cookiesToClearForImport,
  geminiImportTarget,
  listChromiumProfiles,
  perplexityImportTarget,
  readImportableCookies,
  replaceImportedCookies,
  resolveChromiumProfile,
  sessionCookieNames,
  unsupportedPlatformMessage,
  type ChromiumCookieJar,
  type ChromiumCookieRow,
  type ChromiumProfileSource,
  type CookieImportTarget,
} from "@/core/session/chromium-profile.ts";
import { keychainPromptTimeoutMs } from "@/core/session/keychain.ts";

/**
 * These pin the five faults a naive cookie copy produces, each of which fails silently rather
 * than loudly: the unspecified same-site code read as `None`, the domain-hash prefix left on or taken
 * off at the wrong database version, Cloudflare's client-bound cookies carried across, a cookie from
 * outside ChatGPT swept along with the session, and a value that did not decrypt reported as a success.
 *
 * The decryption half is exercised through the ChatGPT target because that is where those faults were
 * found; the target-specific half is pinned once per target, since what an import may carry is the one
 * thing that differs between them.
 */

const password = "brave-safe-storage-password";
const sessionToken = "eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..sensitive-session-material";

function encrypt(plain: string, hostKey: string, version: number): string {
  const key = pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
  // From version 24 Chromium binds the value to its host by prefixing the SHA-256 of the host key.
  const body =
    version >= 24
      ? Buffer.concat([createHash("sha256").update(hostKey).digest(), Buffer.from(plain, "utf8")])
      : Buffer.from(plain, "utf8");
  const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
  return Buffer.concat([Buffer.from("v10", "latin1"), cipher.update(body), cipher.final()]).toString("hex");
}

function row(overrides: Partial<ChromiumCookieRow> & { host_key: string; name: string }): ChromiumCookieRow {
  return {
    path: "/",
    value: "",
    encrypted_value: "",
    expires_utc: 0,
    is_secure: 1,
    is_httponly: 1,
    samesite: -1,
    ...overrides,
  };
}

/** A jar carrying one encrypted cookie per row, built at the requested database version. */
function jar(version: number, rows: ChromiumCookieRow[]): ChromiumCookieJar {
  return {
    version,
    rows: rows.map((entry) =>
      entry.encrypted_value || entry.value
        ? entry
        : { ...entry, encrypted_value: encrypt(`value-of-${entry.name}`, entry.host_key, version) },
    ),
  };
}

const source: ChromiumProfileSource = {
  browser: "brave",
  label: "Brave",
  userDataDir: "/nowhere",
  profileName: "Personal",
  profileDirectory: "Default",
  cookieStore: "/nowhere/Default/Cookies",
  keychainService: "Brave Safe Storage",
};

function read(
  cookieJar: ChromiumCookieJar,
  overrides: Parameters<typeof readImportableCookies>[2] = {},
  target: CookieImportTarget = chatgptImportTarget,
) {
  return readImportableCookies(source, target, {
    platform: "darwin",
    readSafeStoragePassword: async () => password,
    readCookieJar: async () => cookieJar,
    ...overrides,
  });
}

describe("chromium profile cookie import", () => {
  test("decrypts the session token a version 24 database stores behind a domain hash", async () => {
    const cookies = await read(
      jar(24, [
        row({
          host_key: ".chatgpt.com",
          name: "__Secure-next-auth.session-token.0",
          encrypted_value: encrypt(sessionToken, ".chatgpt.com", 24),
        }),
      ]),
    );

    expect(cookies).toHaveLength(1);
    expect(cookies[0]?.value).toBe(sessionToken);
  });

  test("leaves the value intact on a database older than the domain hash", async () => {
    // The mirror of the test above, and the reason the strip is conditional: applying it at version 23
    // removes 32 bytes of real token and yields a session that looks imported and never authenticates.
    const cookies = await read(
      jar(23, [
        row({
          host_key: ".chatgpt.com",
          name: "__Secure-next-auth.session-token.0",
          encrypted_value: encrypt(sessionToken, ".chatgpt.com", 23),
        }),
      ]),
    );

    expect(cookies[0]?.value).toBe(sessionToken);
  });

  test("treats the unspecified same-site code as Lax rather than None", async () => {
    // Chromium writes -1 for "unspecified" and 0 for "None". Reading -1 as None emits SameSite=None
    // without Secure, which Chromium rejects — taking the whole addCookies batch down with it.
    const cookies = await read(
      jar(24, [
        row({ host_key: ".chatgpt.com", name: "unspecified", samesite: -1, is_secure: 0 }),
        row({ host_key: ".chatgpt.com", name: "none", samesite: 0 }),
        row({ host_key: ".chatgpt.com", name: "lax", samesite: 1 }),
        row({ host_key: ".chatgpt.com", name: "strict", samesite: 2 }),
      ]),
    );

    expect(Object.fromEntries(cookies.map((cookie) => [cookie.name, cookie.sameSite]))).toEqual({
      unspecified: "Lax",
      none: "None",
      lax: "Lax",
      strict: "Strict",
    });
    // The combination Chromium refuses must not be constructible from a source jar.
    expect(cookies.filter((cookie) => cookie.sameSite === "None" && !cookie.secure)).toEqual([]);
  });

  test("leaves Cloudflare's client-bound cookies behind", async () => {
    const cookies = await read(
      jar(24, [
        row({ host_key: ".chatgpt.com", name: "cf_clearance" }),
        row({ host_key: ".chatgpt.com", name: "_cfuvid" }),
        row({ host_key: ".auth.openai.com", name: "cf_clearance" }),
        row({ host_key: ".chatgpt.com", name: "__Secure-next-auth.session-token.0" }),
      ]),
    );

    expect(cookies.map((cookie) => cookie.name)).toEqual(["__Secure-next-auth.session-token.0"]);
  });

  test("imports only ChatGPT's own domains", async () => {
    const cookies = await read(
      jar(24, [
        row({ host_key: ".chatgpt.com", name: "a" }),
        row({ host_key: "chatgpt.com", name: "b" }),
        row({ host_key: ".auth.openai.com", name: "c" }),
        row({ host_key: "openai.com", name: "d" }),
        row({ host_key: ".google.com", name: "unrelated" }),
        row({ host_key: ".bank.example", name: "sensitive" }),
        // A suffix that merely ends in the same letters must not match as a subdomain.
        row({ host_key: "notchatgpt.com", name: "lookalike" }),
        row({ host_key: "chatgpt.com.attacker.test", name: "prefixed" }),
      ]),
    );

    expect(cookies.map((cookie) => cookie.name).sort()).toEqual(["a", "b", "c", "d"]);
  });

  test("refuses an encryption scheme it does not implement, naming it", async () => {
    // Chromium's cookie encryption has changed twice recently. A decryptor that guesses at an unknown
    // scheme imports bytes that are not the token, and reports success while doing it.
    const scheme = Buffer.concat([Buffer.from("v20", "latin1"), Buffer.alloc(32, 7)]).toString("hex");
    await expect(
      read(jar(24, [row({ host_key: ".chatgpt.com", name: "session", encrypted_value: scheme })])),
    ).rejects.toThrow('unsupported encryption scheme "v20"');
  });

  test("fails the whole import when one cookie cannot be decrypted, and quotes no bytes", async () => {
    const wrongKey = Buffer.concat([Buffer.from("v10", "latin1"), Buffer.alloc(48, 9)]).toString("hex");
    const cookieJar = jar(24, [
      row({ host_key: ".chatgpt.com", name: "__Secure-next-auth.session-token.0" }),
      row({ host_key: ".chatgpt.com", name: "broken", encrypted_value: wrongKey }),
    ]);

    const failure = await read(cookieJar).catch((error: unknown) => error);

    expect(String(failure)).toContain("could not be decrypted");
    // Neither the ciphertext nor any plaintext may appear in the message a user sees.
    expect(String(failure)).not.toContain(wrongKey);
    expect(String(failure)).not.toContain("value-of-");
  });

  test("refuses a value whose domain hash belongs to a different host", async () => {
    // Version 24's prefix is an integrity check, not packaging. Verifying it is what makes a wrong key
    // or a value lifted from another row a refusal instead of plausible-looking garbage.
    const cookies = jar(24, [
      row({
        host_key: ".auth.openai.com",
        name: "__Secure-next-auth.session-token.0",
        encrypted_value: encrypt(sessionToken, ".chatgpt.com", 24),
      }),
    ]);

    await expect(read(cookies)).rejects.toThrow("could not be decrypted");
  });

  test("prefers a plaintext value over decryption when Chromium stored one", async () => {
    const cookies = await read(jar(24, [row({ host_key: ".chatgpt.com", name: "plain", value: "already-readable" })]));

    expect(cookies[0]?.value).toBe("already-readable");
  });

  test("converts Chromium's clock, and spells a session cookie the way Playwright does", async () => {
    const cookies = await read(
      jar(24, [
        row({ host_key: ".chatgpt.com", name: "session", expires_utc: 0 }),
        // 2026-12-10T00:00:00Z expressed in microseconds since 1601.
        row({
          host_key: ".chatgpt.com",
          name: "persistent",
          expires_utc: (1_796_860_800 + 11_644_473_600) * 1_000_000,
        }),
      ]),
    );

    const byName = Object.fromEntries(cookies.map((cookie) => [cookie.name, cookie.expires]));
    expect(byName.session).toBe(-1);
    expect(byName.persistent).toBe(1_796_860_800);
  });

  test("carries the http-only and secure flags across unchanged", async () => {
    const cookies = await read(
      jar(24, [
        row({ host_key: ".chatgpt.com", name: "strict-flags", is_secure: 1, is_httponly: 1 }),
        row({ host_key: ".chatgpt.com", name: "open-flags", is_secure: 0, is_httponly: 0 }),
      ]),
    );

    const byName = Object.fromEntries(cookies.map((cookie) => [cookie.name, cookie]));
    expect(byName["strict-flags"]).toMatchObject({ secure: true, httpOnly: true });
    expect(byName["open-flags"]).toMatchObject({ secure: false, httpOnly: false });
  });

  test("refuses every platform without a readable operating system credential store", async () => {
    expect(chromiumImportSupported("linux")).toBe(false);
    expect(chromiumImportSupported("win32")).toBe(false);
    expect(chromiumImportSupported("darwin")).toBe(true);

    await expect(read(jar(24, []), { platform: "linux" })).rejects.toThrow(
      unsupportedPlatformMessage(chatgptImportTarget, "linux"),
    );
  });

  test("names the Keychain item when it cannot be read, rather than importing nothing", async () => {
    // A denied Keychain prompt produced an empty import, which read as "this profile has no session".
    await expect(read(jar(24, []), { readSafeStoragePassword: async () => undefined })).rejects.toThrow(
      "Brave Safe Storage",
    );
  });

  test("leaves the user time to type their login password into the Keychain dialog", async () => {
    // Five seconds killed `security` while the dialog was still waiting for the password.
    expect(keychainPromptTimeoutMs).toBeGreaterThanOrEqual(60_000);
    await expect(read(jar(24, []), { readSafeStoragePassword: async () => undefined })).rejects.toThrow(
      `within ${keychainPromptTimeoutMs / 1000} seconds`,
    );
  });
});

describe("Gemini cookie import target", () => {
  test("carries the Google account and leaves every other origin behind", async () => {
    // The point of the target: the session lives on google.com alone, so cookies of Google's other
    // properties would transplant credentials for no gain.
    const cookies = await read(
      jar(24, [
        row({ host_key: ".google.com", name: "__Secure-1PSID" }),
        row({ host_key: ".google.com", name: "__Secure-1PSIDTS" }),
        row({ host_key: "accounts.google.com", name: "LSID" }),
        row({ host_key: "gemini.google.com", name: "COMPASS" }),
        row({ host_key: ".googleusercontent.com", name: "unrelated" }),
        row({ host_key: ".youtube.com", name: "__Secure-1PSID" }),
        row({ host_key: ".google.co.uk", name: "NID" }),
        row({ host_key: ".bank.example", name: "sensitive" }),
        // A lookalike suffix must not match as a subdomain.
        row({ host_key: "notgoogle.com", name: "lookalike" }),
        row({ host_key: "google.com.attacker.test", name: "prefixed" }),
      ]),
      {},
      geminiImportTarget,
    );

    expect(cookies.map((cookie) => `${cookie.domain} ${cookie.name}`).sort()).toEqual([
      ".google.com __Secure-1PSID",
      ".google.com __Secure-1PSIDTS",
      "accounts.google.com LSID",
      "gemini.google.com COMPASS",
    ]);
  });

  test("reads the whole __Secure-1PSID family as a session, and a signed-out profile as none", () => {
    expect(
      sessionCookieNames(geminiImportTarget, [
        { name: "__Secure-1PSIDTS", value: "rotating" },
        { name: "__Secure-1PSID", value: "durable" },
        { name: "NID", value: "state" },
        // A cleared cookie keeps its row; an empty value is not a session.
        { name: "__Secure-1PSIDCC", value: "" },
      ]),
    ).toEqual(["__Secure-1PSID", "__Secure-1PSIDTS"]);
    expect(sessionCookieNames(geminiImportTarget, [{ name: "NID", value: "state" }])).toEqual([]);
  });

  test("names the target in the refusal it prints on an unsupported platform", () => {
    expect(unsupportedPlatformMessage(geminiImportTarget, "linux")).toContain("Gemini session");
    expect(unsupportedPlatformMessage(chatgptImportTarget, "linux")).toContain("ChatGPT session");
  });
});

describe("perplexity cookie import target", () => {
  const session = "__Secure-next-auth.session-token";

  test("carries Perplexity's own session and no other domain's or service's cookie", async () => {
    const cookies = await read(
      jar(24, [
        row({ host_key: "www.perplexity.ai", name: session }),
        row({ host_key: ".perplexity.ai", name: `${session}.0` }),
        // The account that signed in, whichever provider it came from.
        row({ host_key: ".google.com", name: "__Secure-1PSID" }),
        row({ host_key: "accounts.google.com", name: "__Host-GAPS" }),
        row({ host_key: "appleid.apple.com", name: "myacinfo" }),
        // The same cookie name on another next-auth site, and a domain that merely ends the same way.
        row({ host_key: ".chatgpt.com", name: session }),
        row({ host_key: "notperplexity.ai", name: session }),
        row({ host_key: "perplexity.ai.example.com", name: session }),
        // Perplexity's own analytics, load-balancer, and Cloudflare cookies.
        row({ host_key: ".perplexity.ai", name: "cf_clearance" }),
        row({ host_key: ".perplexity.ai", name: "__cf_bm" }),
        row({ host_key: "www.perplexity.ai", name: "pplx.visitor-id" }),
        row({ host_key: "www.perplexity.ai", name: "AWSALB" }),
      ]),
      {},
      perplexityImportTarget,
    );

    expect(cookies.map((cookie) => `${cookie.domain} ${cookie.name}`)).toEqual([
      `www.perplexity.ai ${session}`,
      `.perplexity.ai ${session}.0`,
    ]);
  });

  test("does not even decrypt the cookies it leaves behind", async () => {
    const cookies = await read(
      jar(24, [
        row({ host_key: "www.perplexity.ai", name: session }),
        row({ host_key: ".google.com", name: "SID", encrypted_value: "76393900" }),
        row({ host_key: ".perplexity.ai", name: "other", encrypted_value: "76393900" }),
      ]),
      {},
      perplexityImportTarget,
    );
    expect(cookies).toHaveLength(1);
  });
});

describe("chromium profile resolution", () => {
  let userDataDir: string;

  beforeEach(async () => {
    userDataDir = await mkdtemp(join(tmpdir(), "mini-edith-chromium-profile-"));
    await mkdir(join(userDataDir, "Default"), { recursive: true });
    await mkdir(join(userDataDir, "Profile 2"), { recursive: true });
    await writeFile(join(userDataDir, "Default", "Cookies"), "");
    await writeFile(join(userDataDir, "Profile 2", "Cookies"), "");
    await writeFile(
      join(userDataDir, "Local State"),
      JSON.stringify({
        profile: { info_cache: { Default: { name: "Personal" }, "Profile 2": { name: "Work" } } },
      }),
    );
  });

  afterEach(async () => {
    await rm(userDataDir, { recursive: true, force: true });
  });

  test("resolves the profile by the name the browser shows, not the directory it uses", async () => {
    // The whole point of the lookup: nobody knows their profile is called "Profile 2".
    const resolved = await resolveChromiumProfile({ browser: "brave", profileName: "Work", directory: userDataDir });

    expect(resolved.profileDirectory).toBe("Profile 2");
    expect(resolved.profileName).toBe("Work");
    expect(resolved.cookieStore).toBe(join(userDataDir, "Profile 2", "Cookies"));
    expect(resolved.keychainService).toBe("Brave Safe Storage");
  });

  test("defaults to the Default directory and reports the display name it carries", async () => {
    const resolved = await resolveChromiumProfile({ browser: "brave", directory: userDataDir });

    expect(resolved.profileDirectory).toBe("Default");
    expect(resolved.profileName).toBe("Personal");
  });

  test("lists the available profile names when the requested one does not exist", async () => {
    await expect(
      resolveChromiumProfile({ browser: "brave", profileName: "Personnel", directory: userDataDir }),
    ).rejects.toThrow('Brave has no profile named "Personnel". Available profiles: "Personal", "Work"');
  });

  test("lists the browsers it knows when given one it does not", async () => {
    await expect(resolveChromiumProfile({ browser: "safari", directory: userDataDir })).rejects.toThrow(
      'Unknown browser "safari". Known browsers: brave, chrome, edge, chromium',
    );
  });

  test("names the missing cookie store rather than failing later on an empty import", async () => {
    await rm(join(userDataDir, "Default", "Cookies"));

    await expect(resolveChromiumProfile({ browser: "brave", directory: userDataDir })).rejects.toThrow(
      "has no cookie store at",
    );
  });
});

/**
 * Listing is the half of the import that needs no permission: a cookie's name and host are plain text
 * and only its value is encrypted, so "which profile is signed in" is answerable without opening a
 * Keychain item. These pin that, and the two places the filesystem and `Local State` disagree.
 */
describe("chromium profile listing", () => {
  let home: string;

  const applicationSupport = (browser: string): string => join(home, "Library", "Application Support", browser);

  async function makeProfile(browser: string, directory: string, options: { cookies?: boolean } = {}): Promise<void> {
    await mkdir(join(applicationSupport(browser), directory), { recursive: true });
    if (options.cookies !== false) await writeFile(join(applicationSupport(browser), directory, "Cookies"), "");
  }

  async function makeLocalState(browser: string, names: Record<string, string>): Promise<void> {
    await mkdir(applicationSupport(browser), { recursive: true });
    await writeFile(
      join(applicationSupport(browser), "Local State"),
      JSON.stringify({
        profile: { info_cache: Object.fromEntries(Object.entries(names).map(([key, name]) => [key, { name }])) },
      }),
    );
  }

  /** Every profile whose directory ends in `2` is signed in, so the flag is observable per profile. */
  const probeSession = async (cookieStore: string): Promise<boolean> => cookieStore.includes("Profile 2");

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "mini-edith-chromium-listing-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  test("names each profile as its browser shows it and reports which holds a session", async () => {
    await makeProfile("BraveSoftware/Brave-Browser", "Default");
    await makeProfile("BraveSoftware/Brave-Browser", "Profile 2");
    await makeLocalState("BraveSoftware/Brave-Browser", { Default: "Personal", "Profile 2": "Work" });

    const listings = await listChromiumProfiles({ browser: "brave" }, chatgptImportTarget, {
      homeDirectory: home,
      probeSession,
    });

    expect(listings).toEqual([
      { browser: "brave", label: "Brave", profile: "Personal", directory: "Default", session: false },
      { browser: "brave", label: "Brave", profile: "Work", directory: "Profile 2", session: true },
    ]);
  });

  test("lists a profile the browser has not yet recorded, under its directory name", async () => {
    // A freshly created profile exists on disk before `Local State` is rewritten, and an import that
    // could not name it would be refusing a profile the user can plainly see.
    await makeProfile("BraveSoftware/Brave-Browser", "Default");
    await makeProfile("BraveSoftware/Brave-Browser", "Profile 7");
    await makeLocalState("BraveSoftware/Brave-Browser", { Default: "Personal" });

    const listings = await listChromiumProfiles({ browser: "brave" }, chatgptImportTarget, {
      homeDirectory: home,
      probeSession,
    });

    expect(listings.map((listing) => listing.profile)).toEqual(["Personal", "Profile 7"]);
  });

  test("omits a directory that holds no cookie store", async () => {
    // The mirror case: a deleted profile can leave its directory behind, and it has nothing to import.
    await makeProfile("BraveSoftware/Brave-Browser", "Default");
    await makeProfile("BraveSoftware/Brave-Browser", "Profile 3", { cookies: false });
    await makeLocalState("BraveSoftware/Brave-Browser", { Default: "Personal", "Profile 3": "Deleted" });

    const listings = await listChromiumProfiles({ browser: "brave" }, chatgptImportTarget, {
      homeDirectory: home,
      probeSession,
    });

    expect(listings.map((listing) => listing.directory)).toEqual(["Default"]);
  });

  test("surveys every installed browser and passes over the ones that are absent", async () => {
    await makeProfile("BraveSoftware/Brave-Browser", "Default");
    await makeProfile("Microsoft Edge", "Default");
    await makeLocalState("BraveSoftware/Brave-Browser", { Default: "Personal" });
    await makeLocalState("Microsoft Edge", { Default: "Work" });

    const listings = await listChromiumProfiles({}, chatgptImportTarget, { homeDirectory: home, probeSession });

    // Chrome and Chromium are not installed in this fixture and simply do not appear.
    expect(listings.map((listing) => `${listing.browser}:${listing.profile}`)).toEqual(["brave:Personal", "edge:Work"]);
  });

  // Root reads through mode 000, so the denial this pins cannot be reproduced as root.
  test.skipIf(process.getuid?.() === 0)(
    "reports a denied read with the Full Disk Access remedy, rather than an empty list",
    async () => {
      // The fault this pins: macOS privacy protection refuses the read while `stat` still succeeds, and
      // the survey swallowed the refusal and answered "No results." for a signed-in browser.
      await makeProfile("BraveSoftware/Brave-Browser", "Default");
      await makeLocalState("BraveSoftware/Brave-Browser", { Default: "Personal" });
      const userDataDir = join(home, "Library", "Application Support", "BraveSoftware/Brave-Browser");
      await chmod(userDataDir, 0o000);
      try {
        await expect(
          listChromiumProfiles({ browser: "brave" }, chatgptImportTarget, { homeDirectory: home, probeSession }),
        ).rejects.toThrow(`macOS denied access to Brave's data at ${userDataDir}. Grant Full Disk Access`);
        await expect(resolveChromiumProfile({ browser: "brave" }, { homeDirectory: home })).rejects.toThrow(
          "Grant Full Disk Access",
        );
      } finally {
        await chmod(userDataDir, 0o700);
      }
    },
  );

  test("reports an explicitly named browser that is not installed, rather than an empty list", async () => {
    await expect(
      listChromiumProfiles({ browser: "chrome" }, chatgptImportTarget, { homeDirectory: home, probeSession }),
    ).rejects.toThrow("Google Chrome is not installed at");
  });

  test("refuses a directory that names no browser, because the Keychain item follows the browser", async () => {
    await expect(
      listChromiumProfiles({ directory: home }, chatgptImportTarget, { homeDirectory: home, probeSession }),
    ).rejects.toThrow("--dir names one browser's user-data directory, so it requires --from");
  });

  test("names the browsers it knows when given one it does not", async () => {
    await expect(
      listChromiumProfiles({ browser: "arc" }, chatgptImportTarget, { homeDirectory: home, probeSession }),
    ).rejects.toThrow('Unknown browser "arc". Known browsers: brave, chrome, edge, chromium');
  });
});

describe("replaceImportedCookies", () => {
  const imported = {
    name: "__Secure-next-auth.session-token.0",
    value: "imported-session",
    domain: ".chatgpt.com",
    path: "/",
    expires: -1,
    httpOnly: true,
    secure: true,
    sameSite: "Lax" as const,
  };

  function jar(initial: Array<{ name: string; domain: string; path: string; value?: string }>): {
    cookies: () => Promise<typeof initial>;
    clearCookies: (filter: { name: string; domain: string; path: string }) => Promise<void>;
    addCookies: (cookies: (typeof imported)[]) => Promise<void>;
    snapshot: () => Array<{ name: string; domain: string }>;
    order: string[];
  } {
    let rows = [...initial];
    const order: string[] = [];
    return {
      cookies: async () => rows,
      clearCookies: async (filter) => {
        order.push(`clear:${filter.domain} ${filter.name}`);
        rows = rows.filter(
          (row) => !(row.name === filter.name && row.domain === filter.domain && row.path === filter.path),
        );
      },
      addCookies: async (cookies) => {
        order.push(`add:${cookies.map((cookie) => cookie.name).join(",")}`);
        rows = [
          ...rows.filter(
            (row) =>
              !cookies.some(
                (cookie) => cookie.name === row.name && cookie.domain === row.domain && cookie.path === row.path,
              ),
          ),
          ...cookies,
        ];
      },
      snapshot: () => rows.map((row) => ({ name: row.name, domain: row.domain })),
      order,
    };
  }

  const targets = [
    ["ChatGPT", chatgptImportTarget, ".chatgpt.com"],
    ["Gemini", geminiImportTarget, ".google.com"],
    ["Perplexity", perplexityImportTarget, "www.perplexity.ai"],
  ] as const;

  describe.each(targets)("after a failed %s import", (_name, target, domain) => {
    const session = { ...imported, name: target.session.prefix, domain };
    const stored = [
      { ...session, value: "earlier-session", expires: 1_900_000_000, sameSite: "None" as const },
      { ...session, name: "cf_clearance", value: "earlier-clearance", httpOnly: false },
      { ...session, name: "other", domain: "other.example.test", value: "another-site" },
    ];
    const byName = (rows: readonly { name: string }[]) => rows.toSorted((a, b) => a.name.localeCompare(b.name));
    const failure = (store: ReturnType<typeof jar>) =>
      replaceImportedCookies(store, target, [session]).then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    /** Refuses the first `count` writes with a message like Playwright's, which quotes the cookie. */
    const refusing = (count: number) => {
      const store = jar(stored);
      const write = store.addCookies;
      let writes = 0;
      store.addCookies = async (cookies) => {
        writes += 1;
        if (writes <= count) throw new Error(`Invalid cookie fields ${JSON.stringify(cookies)}`);
        await write(cookies);
      };
      return store;
    };

    test("the earlier cookies are all back, whole", async () => {
      const store = refusing(1);
      const error = await failure(store);
      expect(error?.message).toContain("The profile was put back as it was before the import.");
      expect(byName(await store.cookies())).toEqual(byName(stored));
      expect(Bun.inspect(error)).not.toMatch(/imported-session|earlier-/);
    });

    test("a session the browser dropped without a word counts as failed", async () => {
      const store = jar(stored);
      const write = store.addCookies;
      store.addCookies = (cookies) => write(cookies.filter((cookie) => cookie.value !== session.value));
      expect((await failure(store))?.message).toContain("could not be written");
      expect(byName(await store.cookies())).toEqual(byName(stored));
    });

    test("a restore that fails too is said, without a value", async () => {
      const error = await failure(refusing(2));
      expect(error?.message).toContain("could not be put back either, so sign in again.");
      expect(Bun.inspect(error)).not.toMatch(/imported-session|earlier-/);
    });

    test("cookies a failed write left behind are gone after the restore", async () => {
      const store = jar(stored);
      const write = store.addCookies;
      let writes = 0;
      store.addCookies = async (cookies) => {
        writes += 1;
        await write(writes === 1 ? [{ ...session, name: `${session.name}.half` }] : cookies);
        if (writes === 1) throw new Error("half written");
      };
      expect((await failure(store))?.message).toContain("put back as it was");
      expect(byName(await store.cookies())).toEqual(byName(stored));
    });

    test("a restore that lands with another value is said too", async () => {
      const store = refusing(1);
      const write = store.addCookies;
      store.addCookies = (cookies) => write(cookies.map((cookie) => ({ ...cookie, value: "other" })));
      expect((await failure(store))?.message).toContain("could not be put back either");
    });

    test("a restore the browser dropped without a word is said too", async () => {
      const store = refusing(1);
      const write = store.addCookies;
      store.addCookies = (cookies) => write(cookies.filter((cookie) => cookie.value !== "earlier-session"));
      expect((await failure(store))?.message).toContain("could not be put back either");
    });
  });

  test("drops leftovers on the target's domains, including cookies the import will not carry", async () => {
    const store = jar([
      { name: "cf_clearance", domain: ".chatgpt.com", path: "/" },
      { name: "cf_chl_rc_ni", domain: "chatgpt.com", path: "/" },
      { name: "preference", domain: "other.example.test", path: "/" },
    ]);

    expect(
      cookiesToClearForImport(chatgptImportTarget, await store.cookies())
        .map((cookie) => cookie.name)
        .sort(),
    ).toEqual(["cf_chl_rc_ni", "cf_clearance"]);

    await replaceImportedCookies(store, chatgptImportTarget, [imported]);

    expect(store.snapshot()).toEqual([
      { name: "preference", domain: "other.example.test" },
      { name: imported.name, domain: imported.domain },
    ]);
    expect(store.order[0]?.startsWith("clear:")).toBe(true);
    expect(store.order.at(-1)).toBe("add:__Secure-next-auth.session-token.0");
  });

  test("replaces Google cookies and leaves every other origin in the profile", async () => {
    const store = jar([
      { name: "__Secure-1PSID", domain: ".google.com", path: "/", value: "stale" },
      { name: "preference", domain: "other.example.test", path: "/" },
      { name: "cf_clearance", domain: ".chatgpt.com", path: "/" },
    ]);
    const account = {
      name: "__Secure-1PSIDTS",
      value: "imported-account",
      domain: ".google.com",
      path: "/",
      expires: -1,
      httpOnly: true,
      secure: true,
      sameSite: "None" as const,
    };

    await replaceImportedCookies(store, geminiImportTarget, [account]);

    expect(store.snapshot()).toEqual([
      { name: "preference", domain: "other.example.test" },
      { name: "cf_clearance", domain: ".chatgpt.com" },
      { name: account.name, domain: account.domain },
    ]);
  });
});

/**
 * The plain window's wait reads this to learn a fresh `cf_clearance` reached disk. The read goes through
 * the same `/usr/bin/sqlite3` subprocess as an import, so it is exercised against a real database file.
 */
describe("cookieFingerprint", () => {
  const sqlite3 = "/usr/bin/sqlite3";
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "mini-edith-cookie-fingerprint-"));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  function writeStore(rows: Array<{ host: string; name: string; blob: string }>): string {
    const store = join(directory, "Cookies");
    const values = rows.map((row) => `('${row.host}', '${row.name}', '/', '', X'${row.blob}', 0, 1, 1, -1)`);
    execFileSync(sqlite3, [
      store,
      "CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');" +
        " CREATE TABLE cookies (host_key TEXT, name TEXT, path TEXT, value TEXT, encrypted_value BLOB," +
        " expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER);" +
        (values.length ? ` INSERT INTO cookies VALUES ${values.join(", ")};` : ""),
    ]);
    return store;
  }

  test.skipIf(!existsSync(sqlite3))("changes when the cookie is replaced, and only then", async () => {
    const before = writeStore([
      { host: ".chatgpt.com", name: "cf_clearance", blob: "763130AA" },
      { host: ".chatgpt.com", name: "oai-did", blob: "763130BB" },
    ]);
    const first = await cookieFingerprint(before, "cf_clearance", "chatgpt.com");
    expect(first).toBeDefined();
    expect(await cookieFingerprint(before, "cf_clearance", "chatgpt.com")).toBe(first);

    await rm(before);
    const after = writeStore([{ host: ".chatgpt.com", name: "cf_clearance", blob: "763130CC" }]);
    expect(await cookieFingerprint(after, "cf_clearance", "chatgpt.com")).not.toBe(first);
  });

  test.skipIf(!existsSync(sqlite3))("is undefined without the cookie, or without the store", async () => {
    const store = writeStore([{ host: ".cloudflare.com", name: "cf_clearance", blob: "763130AA" }]);
    expect(await cookieFingerprint(store, "cf_clearance", "chatgpt.com")).toBeUndefined();
    expect(await cookieFingerprint(join(directory, "missing"), "cf_clearance", "chatgpt.com")).toBeUndefined();
  });
});
