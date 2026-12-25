import { describe, expect, test } from "bun:test";
import { withoutCallLog } from "@/core/http/playwright-error.ts";

const sessionCookie = "__Secure-next-auth.session-token=4f1c0ffee5ecret";

/** The shape Playwright gives a failed `APIRequestContext` call, call log and request headers included. */
const playwrightMessage = [
  "apiRequestContext.get: Timeout 60000ms exceeded.",
  "Call log:",
  "  - → GET https://chatgpt.example.test/backend-api/conversations",
  "  -   user-agent: Mozilla/5.0",
  `  -   cookie: ${sessionCookie}`,
  "  - ← 200 OK",
].join("\n");

describe("Playwright request errors", () => {
  test("are dropped from a message that reaches a printer some other way", () => {
    const stripped = withoutCallLog(playwrightMessage);
    expect(stripped).toBe("apiRequestContext.get: Timeout 60000ms exceeded.");
    expect(withoutCallLog("first line\nsecond line")).toBe("first line\nsecond line");
  });
});
