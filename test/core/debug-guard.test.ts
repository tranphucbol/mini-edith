import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Linter } from "eslint";

/**
 * The structural half of the secrecy guard of docs/decisions/009_debug_channel_modes_and_records.md:
 * this fails if the selectors are deleted from `eslint.config.js`, not merely if a message is
 * interpolated. The existing secrecy tests guard the helpers they were written against, not the
 * channel, so nothing else would notice a `logger.log({ message: "GET " + url })` added a year from now.
 */
const configSource = readFileSync(new URL("../../eslint.config.js", import.meta.url), "utf8");

/** The selectors as `eslint.config.js` actually declares them, read from the file rather than imported. */
function guardSelectors(): string[] {
  const guard = configSource.slice(configSource.indexOf('"no-restricted-syntax"'));
  const block = guard.slice(0, guard.indexOf("\n  },"));
  return [...block.matchAll(/selector:\s*"([^"]+)"/g)].map((match) => match[1]);
}

function violations(source: string): number {
  const linter = new Linter();
  return linter.verify(source, {
    languageOptions: { ecmaVersion: 2022, sourceType: "module" },
    rules: {
      "no-restricted-syntax": ["error", ...guardSelectors().map((selector) => ({ selector, message: "static" }))],
    },
  }).length;
}

describe("the debug message guard", () => {
  test("is declared in eslint.config.js", () => {
    expect(configSource).toContain('"no-restricted-syntax"');
    expect(guardSelectors().length).toBe(2);
  });

  test("rejects a template-literal message", () => {
    expect(violations('logger.log({ level: "trace", message: `GET ${url}` });')).toBe(1);
  });

  test("rejects a concatenated message", () => {
    expect(violations('logger.log({ level: "trace", message: "GET " + url });')).toBe(1);
  });

  test("accepts a static message carrying its data in fields", () => {
    expect(violations('logger.log({ level: "trace", message: "gemini.request", fields: { url } });')).toBe(0);
  });
});
