import { describe, expect, test } from "bun:test";
import {
  maxPromptLength,
  parseConversationId,
  parsePerplexityModel,
  parseRequest,
  perplexityProtocolVersion as version,
} from "@/services/perplexity/protocol.ts";

const prompt = (text: string) => ({ kind: "prompt", version, prompt: text, files: [], search: false });

describe("the Perplexity protocol", () => {
  test("takes a conversation id or its whole address, and no other site's", () => {
    for (const kind of ["session", "search"]) {
      expect(parseConversationId(`https://www.perplexity.ai/${kind}/some-title-Ab12cd`)).toBe("some-title-Ab12cd");
    }
    expect(parseConversationId(" some-title-Ab12cd ")).toBe("some-title-Ab12cd");
    for (const id of ["https://example.test/search/some-title-Ab12cd", "../../settings", "short", 7]) {
      expect(() => parseConversationId(id)).toThrow("Invalid Perplexity conversation id");
    }
  });

  test("reads model names without case", () => {
    expect(parsePerplexityModel("Claude-Sonnet-5.5")).toBe("claude-sonnet-5.5");
    expect(() => parsePerplexityModel("a b")).toThrow("Invalid Perplexity model");
  });

  test("refuses a prompt the page would turn into a file, directly and as a job", () => {
    const longest = "x".repeat(maxPromptLength);
    expect(parseRequest(prompt(longest))).toMatchObject({ kind: "prompt" });
    expect(() => parseRequest(prompt(`${longest}x`))).toThrow("Nothing was sent");
    expect(() => parseRequest({ kind: "submit", version, job: prompt(`${longest}x`) })).toThrow("40001 characters");
  });

  test("asks for a restart on another version", () => {
    expect(() => parseRequest({ ...prompt("x"), version: version + 1 })).toThrow();
  });
});
