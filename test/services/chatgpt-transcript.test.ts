import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  formatTranscript,
  readConversationList,
  readTranscript,
  storedMessage,
  untitledConversation,
  type ChatGptTranscript,
} from "@/services/chatgpt/transcript.ts";

/**
 * The fixtures are the recorded shapes decision 014 measured, scrubbed of account identifiers: a tree
 * with an abandoned branch, four `assistant/all/text` nodes of which three are thinking preambles, the
 * private-reasoning and tool nodes that each defeat a different one of the three filters, and one
 * answer's `content_references` beside one user message's `custom_symbol_offsets`.
 */

const detail: unknown = JSON.parse(
  readFileSync(join(import.meta.dir, "../fixtures/chatgpt-conversation.json"), "utf8"),
);
const list: unknown = JSON.parse(
  readFileSync(join(import.meta.dir, "../fixtures/chatgpt-conversations-list.json"), "utf8"),
);

/** A one-exchange conversation whose middle node is whatever a filter case needs to exclude. */
function conversationWith(node: { author: { role: string }; recipient: string; content: Record<string, unknown> }) {
  return {
    title: "Filter case",
    conversation_id: "conversation-filter",
    current_node: "answer",
    mapping: {
      root: { id: "root", message: null, parent: null, children: ["question"] },
      question: {
        id: "question",
        message: {
          author: { role: "user" },
          recipient: "all",
          content: { content_type: "text", parts: ["the question"] },
        },
        parent: "root",
        children: ["middle"],
      },
      middle: {
        id: "middle",
        message: { ...node, metadata: {} },
        parent: "question",
        children: ["answer"],
      },
      answer: {
        id: "answer",
        message: {
          author: { role: "assistant" },
          recipient: "all",
          content: { content_type: "text", parts: ["the answer"] },
        },
        parent: "middle",
        children: [],
      },
    },
  };
}

function texts(transcript: ChatGptTranscript): string[] {
  return transcript.turns.map((turn) => `${turn.role}: ${turn.text}`);
}

describe("ChatGPT conversation list", () => {
  test("names each conversation with its id, title, and update instant", () => {
    const summaries = readConversationList(list);

    expect(summaries).toEqual([
      {
        id: "00000000-0000-4000-8000-0000000000c1",
        title: "Deno unstable KV flag history",
        updated: "2025-06-27T04:33:20.000Z",
        archived: false,
      },
      {
        id: "00000000-0000-4000-8000-0000000000c2",
        title: "Archived: Bun test runner flags",
        updated: "2025-06-26T02:06:40.000Z",
        archived: true,
      },
      {
        id: "00000000-0000-4000-8000-0000000000c3",
        title: untitledConversation,
        updated: "2025-06-25T01:05:00.000Z",
        archived: false,
      },
    ]);
  });

  test("reads both measured timestamp encodings, so no row renders empty", () => {
    // The list endpoint was measured returning a zoneless ISO string and the detail endpoint epoch
    // seconds. A reader that accepts one of the two leaves the other column blank and says nothing.
    const summaries = readConversationList(list);
    expect(summaries[0].updated).not.toBe("");
    expect(summaries[1].updated).not.toBe("");
  });

  test("skips an entry with no id rather than emitting a row that names nothing", () => {
    expect(readConversationList({ items: [{ title: "no id here" }, { id: "keep", title: "kept" }] })).toEqual([
      { id: "keep", title: "kept", updated: "", archived: false },
    ]);
  });

  test("treats a body with no items as an empty list", () => {
    expect(readConversationList({})).toEqual([]);
    expect(readConversationList(null)).toEqual([]);
    expect(readConversationList("nonsense")).toEqual([]);
  });
});

describe("ChatGPT transcript", () => {
  test("reads only the live chain, not every branch in the mapping", () => {
    // The fixture's `mapping` lists the abandoned edited prompt and its answer first, so a reader that
    // iterates keys instead of walking `current_node` up `parent` reports a question never asked.
    const transcript = readTranscript(detail);

    expect(transcript.conversation).toBe("00000000-0000-4000-8000-0000000000c1");
    expect(transcript.title).toBe("Deno unstable KV flag history");
    expect(transcript.turns.map((turn) => turn.role)).toEqual(["user", "assistant"]);
    expect(JSON.stringify(transcript)).not.toContain("nothing here was ever kept");
    expect(JSON.stringify(transcript)).not.toContain("relase");
  });

  test("keeps exactly one assistant turn out of four assistant text nodes", () => {
    // Three of the four carried `is_thinking_preamble_message`. Keeping them all reports four answers
    // to one question; this is the case a naive keep-all fails.
    const transcript = readTranscript(detail);
    const answers = transcript.turns.filter((turn) => turn.role === "assistant");

    expect(answers).toHaveLength(1);
    expect(answers[0].text).toStartWith("The `--unstable-kv` flag arrived in **Deno 1.38**");
    expect(answers[0].text).not.toContain("Looking up the Deno release notes now");
    expect(answers[0].text).not.toContain("Confirming the flag against the 1.38 notes");
    expect(answers[0].text).not.toContain("One more check on the Deno 2 removal");
  });

  test("excludes the model's private reasoning, which role and recipient alone admit", () => {
    const transcript = readTranscript(
      conversationWith({
        author: { role: "assistant" },
        recipient: "all",
        content: { content_type: "thoughts", parts: ["private reasoning"] },
      }),
    );

    expect(texts(transcript)).toEqual(["user: the question", "assistant: the answer"]);
  });

  test("excludes a reasoning recap, which role and recipient alone admit", () => {
    const transcript = readTranscript(
      conversationWith({
        author: { role: "assistant" },
        recipient: "all",
        content: { content_type: "reasoning_recap", parts: ["recap of the reasoning"] },
      }),
    );

    expect(texts(transcript)).toEqual(["user: the question", "assistant: the answer"]);
  });

  test("excludes tool output, which content type and recipient alone admit", () => {
    const transcript = readTranscript(
      conversationWith({
        author: { role: "tool" },
        recipient: "all",
        content: { content_type: "text", parts: ["raw search results"] },
      }),
    );

    expect(texts(transcript)).toEqual(["user: the question", "assistant: the answer"]);
  });

  test("excludes a message addressed to a tool rather than to the user", () => {
    const transcript = readTranscript(
      conversationWith({
        author: { role: "assistant" },
        recipient: "web.run",
        content: { content_type: "text", parts: ['search("something")'] },
      }),
    );

    expect(texts(transcript)).toEqual(["user: the question", "assistant: the answer"]);
  });

  /** Measured December 12, 2026: a repeat of an answer's second half, which the ChatGPT page never shows. */
  test("excludes an answer ChatGPT hides from the conversation", () => {
    const conversation = conversationWith({
      author: { role: "assistant" },
      recipient: "all",
      content: { content_type: "text", parts: ["the answer"] },
    });
    conversation.mapping.answer.message = {
      ...conversation.mapping.answer.message,
      content: { content_type: "text", parts: ["the answer's second half again"] },
      metadata: { is_visually_hidden_from_conversation: true },
    } as typeof conversation.mapping.answer.message;

    expect(texts(readTranscript(conversation))).toEqual(["user: the question", "assistant: the answer"]);
  });

  test("finds a stored message by id anywhere in the mapping", () => {
    const conversation = conversationWith({
      author: { role: "assistant" },
      recipient: "all",
      content: { content_type: "text", parts: ["middle"] },
    });
    conversation.mapping.middle.message = { ...conversation.mapping.middle.message, id: "m-1" } as never;

    expect(storedMessage(conversation, "m-1")?.content?.parts).toEqual(["middle"]);
    expect(storedMessage(conversation, "absent")).toBeUndefined();
    expect(storedMessage(null, "m-1")).toBeUndefined();
  });

  test("renders the stored citations exactly as a live answer's, leaving no sentinel behind", () => {
    const answer = readTranscript(detail).turns.find((turn) => turn.role === "assistant");

    expect(answer?.text).toContain("[1]");
    expect(answer?.text).toContain("[2]");
    expect(answer?.text).toContain("[3]");
    expect(answer?.text).not.toMatch(/[\ue200-\ue206]/u);
    expect(answer?.citations).toEqual([
      {
        number: 1,
        title: "Deno 1.38: HTML doc generator, deno.lock v3, and more",
        // The `utm_source=chatgpt.com` ChatGPT appends is attribution rather than address.
        url: "https://deno.com/blog/v1.38",
        attribution: "Deno",
        published: "2023-11-15",
      },
      {
        number: 2,
        title: "Deno KV · Deno Docs",
        url: "https://docs.deno.com/deploy/kv/manual/",
        attribution: "Deno Docs",
        published: undefined,
      },
      {
        number: 3,
        title: "Stabilizing Deno KV",
        url: "https://deno.com/blog/kv-stable",
        attribution: "Deno",
        published: "2024-06-26",
      },
    ]);
  });

  test("strips the web-search pill from the user turn and reports the exchange as searched", () => {
    const transcript = readTranscript(detail);

    expect(transcript.turns[0]).toEqual({
      role: "user",
      text: "which Deno release first shipped the --unstable-kv flag?",
      citations: [],
      images: [],
      searched: true,
    });
    // Carried onto the answer, because only the stored user message records the hint; read per node,
    // an answer full of citations would report `searched: false`.
    expect(transcript.turns[1].searched).toBe(true);
  });

  test("reports an unsearched exchange as unsearched", () => {
    const transcript = readTranscript(
      conversationWith({
        author: { role: "assistant" },
        recipient: "all",
        content: { content_type: "thoughts", parts: ["ignored"] },
      }),
    );

    expect(transcript.turns.every((turn) => !turn.searched)).toBe(true);
  });

  test("names the recovery when the body carries no readable conversation", () => {
    for (const body of [null, {}, { mapping: {} }, { current_node: "x" }]) {
      expect(() => readTranscript(body)).toThrow("mini-edith chatgpt list");
    }
  });

  test("stops rather than hanging on a mapping whose parents form a cycle", () => {
    const transcript = readTranscript({
      conversation_id: "cyclic",
      current_node: "a",
      mapping: {
        a: { id: "a", message: null, parent: "b", children: [] },
        b: { id: "b", message: null, parent: "a", children: [] },
      },
    });

    expect(transcript.turns).toEqual([]);
  });

  test("falls back to a placeholder title rather than an empty heading", () => {
    const transcript = readTranscript({ current_node: "root", mapping: { root: { id: "root", message: null } } });

    expect(transcript.title).toBe(untitledConversation);
    expect(transcript.conversation).toBe("root");
  });
});

describe("ChatGPT transcript rendering", () => {
  test("prefixes each turn with its speaker and prints the answer's sources", () => {
    const rendered = formatTranscript(readTranscript(detail));

    expect(rendered).toStartWith("Deno unstable KV flag history (00000000-0000-4000-8000-0000000000c1)\n\nYou:\n");
    expect(rendered).toContain("\n\nChatGPT:\n");
    expect(rendered).toContain("Sources:\n[1] Deno — Deno 1.38");
    expect(rendered).not.toMatch(/[\ue200-\ue206]/u);
  });

  test("omits the sources block for a turn that cited nothing", () => {
    const rendered = formatTranscript({
      conversation: "c",
      title: "t",
      turns: [{ role: "user", text: "hi", citations: [], images: [], searched: false }],
    });

    expect(rendered).toBe("t (c)\n\nYou:\nhi");
  });
});
