import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { ChatGptMessageEnvelope } from "@/services/chatgpt/delta.ts";
import { applyStream, conversationId, messageText, selectAnswer } from "@/services/chatgpt/delta.ts";

/**
 * A distilled capture of a real search-backed turn: every delta frame, one of each side-channel frame
 * type, with tokens redacted and identifiers made deterministic. It is the only evidence that the applier
 * matches the wire protocol rather than matching this suite's idea of it.
 */
const fixture = readFileSync(join(import.meta.dir, "../fixtures/chatgpt-search.sse"), "utf8");

function data(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}`;
}

function stream(...payloads: unknown[]): ReturnType<typeof applyStream> {
  return applyStream(payloads.map(data).join("\n"));
}

function requireAnswer(raw: string): ChatGptMessageEnvelope {
  const envelope = selectAnswer(applyStream(raw));
  if (!envelope) throw new Error("the stream carried no assistant answer");
  return envelope;
}

describe("ChatGPT stream applier", () => {
  test("reassembles the recorded turn", () => {
    const applied = applyStream(fixture);
    const answer = requireAnswer(fixture);

    expect(applied.messages).toHaveLength(14);
    expect(answer.message?.status).toBe("finished_successfully");
    expect(answer.message?.recipient).toBe("all");
    expect(messageText(answer)).toHaveLength(364);
    expect(answer.message?.metadata?.content_references).toHaveLength(3);
  });

  /**
   * The protocol's sticky fields, and the reason this module is separately tested. A frame carrying only
   * `v` inherits the last named operation and pointer, so an applier that requires `o` drops most of the
   * answer text while still producing fluent prose and raising nothing.
   */
  test("inherits the operation and pointer from the last frame that named them", () => {
    const applied = stream(
      {
        p: "",
        o: "add",
        v: { message: { author: { role: "assistant" }, recipient: "all", content: { parts: [""] } } },
        c: 0,
      },
      { p: "/message/content/parts/0", o: "append", v: "first", c: 1 },
      { v: " second", c: 2 },
      { v: " third", c: 3 },
    );

    expect(messageText(applied.messages[0])).toBe("first second third");
  });

  /**
   * Measured on a turn that read an uploaded file: the stream interleaves messages, each frame naming the
   * one it mutates by the `c` it was installed with. Without that, the answer's text landed in the
   * commentary message and the reply came back as fragments.
   */
  test("applies each frame to the message its stream index names", () => {
    const applied = stream(
      {
        p: "",
        o: "add",
        v: { message: { author: { role: "assistant" }, recipient: "all", content: { parts: [""] } } },
        c: 11,
      },
      {
        v: { message: { author: { role: "assistant" }, recipient: "file_search", content: { parts: [""] } } },
        c: 12,
      },
      { p: "/message/content/parts/0", o: "append", v: "The budget", c: 11 },
      { v: "reading", c: 12 },
      { v: " is $7,340", c: 11 },
      { v: " at [08:43]." },
      { v: " the file", c: 12 },
    );
    const answer = selectAnswer(applied);

    expect(applied.messages).toHaveLength(2);
    expect(answer && messageText(answer)).toBe("The budget is $7,340 at [08:43].");
    expect(messageText(applied.messages[1])).toBe("reading the file");
  });

  test("does not reproduce the truncation a non-sticky applier produces", () => {
    const answer = messageText(requireAnswer(fixture));

    // The exact string a non-sticky applier emits from this same capture.
    expect(answer).not.toBe("The current **stable Deno it as the **Latest** release.");
    expect(answer).toContain("You can verify your installed version with");
    expect(answer).toContain("deno upgrade");
  });

  test("appends by the target's runtime type rather than by pointer", () => {
    const applied = stream(
      {
        p: "",
        o: "add",
        v: {
          message: {
            content: { parts: ["a"] },
            metadata: { safe_urls: ["one"], content_references: [{ type: "hidden" }] },
          },
        },
      },
      { p: "/message/content/parts/0", o: "append", v: "b" },
      { p: "/message/metadata/safe_urls", o: "append", v: ["two"] },
      {
        p: "/message/metadata/content_references/0",
        o: "append",
        v: { type: "grouped_webpages", items: [{ url: "https://example.test/" }] },
      },
    );
    const message = applied.messages[0].message;

    expect(message?.content?.parts).toEqual(["ab"]);
    expect(message?.metadata?.safe_urls).toEqual(["one", "two"]);
    expect(message?.metadata?.content_references?.[0]).toEqual({
      type: "grouped_webpages",
      items: [{ url: "https://example.test/" }],
    });
  });

  test("applies a patch batch and defaults each entry's own operation and pointer", () => {
    const applied = stream(
      { p: "", o: "add", v: { message: { content: { parts: ["a"] }, status: "in_progress" } } },
      {
        p: "",
        o: "patch",
        v: [
          { p: "/message/content/parts/0", o: "append", v: "b" },
          { p: "/message/status", o: "replace", v: "finished_successfully" },
        ],
      },
      { v: [{ p: "/message/content/parts/0", o: "append", v: "c" }] },
    );
    const message = applied.messages[0].message;

    expect(message?.content?.parts).toEqual(["abc"]);
    expect(message?.status).toBe("finished_successfully");
  });

  test("removes an object key and an array element", () => {
    const applied = stream(
      {
        p: "",
        o: "add",
        v: { message: { metadata: { content_references: [{ invalid: true }], safe_urls: ["a", "b"] } } },
      },
      { p: "/message/metadata/content_references/0/invalid", o: "remove" },
      { p: "/message/metadata/safe_urls/0", o: "remove" },
    );
    const metadata = applied.messages[0].message?.metadata;

    expect(metadata?.content_references?.[0]).toEqual({});
    expect(metadata?.safe_urls).toEqual(["b"]);
  });

  test("keeps typed frames out of the message tree", () => {
    const applied = applyStream(fixture);

    expect([...new Set(applied.frames.map((frame) => frame.type))].sort()).toEqual([
      "conversation_detail_metadata",
      "input_message",
      "message_marker",
      "message_stream_complete",
      "resume_conversation_token",
      "server_ste_metadata",
      "title_generation",
      "url_moderation",
    ]);
  });

  test("selects the reply addressed to the user rather than a hidden message or a tool call", () => {
    const applied = stream(
      {
        p: "",
        o: "add",
        v: { message: { author: { role: "system" }, recipient: "all", content: { parts: ["hidden"] } } },
      },
      {
        v: { message: { author: { role: "assistant" }, recipient: "web", content: { parts: ["search query"] } } },
      },
      { v: { message: { author: { role: "assistant" }, recipient: "all", content: { parts: ["the answer"] } } } },
    );
    const answer = selectAnswer(applied);

    expect(applied.messages).toHaveLength(3);
    expect(answer && messageText(answer)).toBe("the answer");
  });

  test("stops at the terminator and skips a frame it cannot parse", () => {
    const applied = applyStream(
      [
        data({ p: "", o: "add", v: { message: { content: { parts: ["a"] } } } }),
        "data: {not json",
        data({ p: "/message/content/parts/0", o: "append", v: "b" }),
        "data: [DONE]",
        data({ p: "/message/content/parts/0", o: "append", v: "c" }),
      ].join("\n"),
    );

    expect(messageText(applied.messages[0])).toBe("ab");
  });

  test("reads the conversation from the fixture's side-channel frames", () => {
    expect(conversationId(applyStream(fixture))).toBe("00000000-0000-4000-8000-000000000000");
    expect(conversationId({ messages: [], frames: [] })).toBeUndefined();
  });
});
