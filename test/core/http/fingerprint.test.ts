import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import {
  fingerprintHeaderName,
  fingerprintHeaders,
  fingerprintToken,
  setFingerprintEnabled,
} from "@/core/http/fingerprint.ts";
import { embeddedVersion } from "@/core/version.ts";

afterEach(() => setFingerprintEnabled(true));

describe("request fingerprint (decision 022)", () => {
  test("names mini-edith and its version, and nothing about the user or the machine", () => {
    expect(fingerprintToken()).toBe(`mini-edith/${embeddedVersion()}`);
    expect(fingerprintToken()).toMatch(/^mini-edith\/\S+$/);
    const { username } = userInfo();
    for (const value of Object.values(fingerprintHeaders())) {
      expect(value).not.toContain(username);
      expect(value).not.toContain(hostname());
    }
  });

  test("a browserless transport replaces its User-Agent and adds X-Mini-Edith-Client", () => {
    expect(fingerprintHeaderName).toBe("X-Mini-Edith-Client");
    expect(fingerprintHeaders()).toEqual({
      "User-Agent": fingerprintToken(),
      "X-Mini-Edith-Client": fingerprintToken(),
    });
  });

  test("the fingerprint setting turns every header off", () => {
    setFingerprintEnabled(false);

    expect(fingerprintHeaders()).toEqual({});
  });
});

/**
 * Guardrail: each transport mini-edith sends its own requests through carries the fingerprint, and the
 * persistent browser context, whose pages are the user's own browsing, is never given a User-Agent or
 * extra headers.
 */
describe("request fingerprint guardrail", () => {
  const root = join(import.meta.dir, "..", "..", "..", "src");
  const source = (path: string) => readFileSync(join(root, path), "utf8");
  const sources = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".ts"));
  const sendsOwnRequests = /context\.request\.|this\.fetch\(|\bfetch\(/;
  // Page-driven calls run inside the user's browser pages and are deliberately left untagged.
  const pageLane = new Set(["browser/chatgpt.ts", "browser/gemini.ts", "browser/perplexity.ts"]);

  test("every transport that sends its own requests merges the fingerprint", () => {
    const senders = sources.filter((path) => sendsOwnRequests.test(source(path)) && !pageLane.has(path));

    expect(senders).toEqual(["core/http/openai-images.ts"]);
    for (const path of senders) expect(source(path)).toContain("fingerprintHeaders()");
  });

  test("the browser context is never launched with a User-Agent or extra headers", () => {
    for (const path of sources.filter((path) => path.startsWith("browser/"))) {
      expect({ path, text: source(path) }).not.toEqual(
        expect.objectContaining({ text: expect.stringMatching(/userAgent\s*:|extraHTTPHeaders/) }),
      );
    }
  });

  test("every process reads the fingerprint setting before it runs a command", () => {
    expect(source("cli/application.ts")).toContain("setFingerprintEnabled(settings.fingerprint !== false)");
  });
});
