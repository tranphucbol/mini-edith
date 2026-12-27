import { describe, expect, test } from "bun:test";
import { formatSources } from "@/services/assistant/sources.ts";
import { formatTranscript } from "@/services/assistant/transcript.ts";
import { modelNameFromLabel, readModelIds, readModels, readPlan, readUsage } from "@/services/perplexity/models.ts";
import {
  readConversation,
  readConversationList,
  requireGrounding,
  verifyTurn,
  type PerplexityTurn,
} from "@/services/perplexity/thread.ts";
import {
  account,
  blocks as recordedBlocks,
  conversationId,
  entry,
  listed,
  modelConfig,
  rateLimit,
  saved,
  webResults,
} from "./records.ts";

const turnOf = (overrides: Record<string, unknown> = {}): PerplexityTurn =>
  readConversation(saved([entry(overrides)])).turns[0];

describe("a saved Perplexity conversation", () => {
  test("gives the prompt, the answer, and every source with its number", () => {
    const conversation = readConversation(saved([entry()]));
    expect(conversation).toEqual({
      title: "Capital of France",
      turns: [
        {
          id: "turn-1",
          prompt: "What is the capital of France?",
          answer: "Paris [1][2].",
          sources: [
            { number: 1, title: "Paris", url: "https://example.org/paris" },
            { number: 2, title: "France", url: "https://example.com/france" },
          ],
          files: [],
          modelName: "turbo",
          mode: "pro",
          state: "done",
          created: "2026-12-26T01:02:03.456Z",
        },
      ],
    });
    // The record also names the account and carries a token that may write to the conversation.
    expect(JSON.stringify(conversation)).not.toContain("not-to-be-shown");
  });

  const text = (markdown: Record<string, unknown>) => ({ intended_usage: "ask_text", markdown_block: markdown });
  const sources = (web_results: unknown) => ({ intended_usage: "web_results", web_result_block: { web_results } });

  const paris = { number: 1, title: "Paris", url: "https://example.org/paris" };
  const france = { number: 2, title: "France", url: "https://example.com/france" };
  const file = { name: "my notes.txt", url: "file:///private/my-notes" };
  /** A cited number that is no web page: the results, the answer, and the sources beside it. */
  const kept: [string, unknown[], string, unknown[]][] = [
    ["a number no result has", webResults, "In 2020 [5], twice [5].", [paris, france, { number: 5 }]],
    ["an index into a list", webResults, "Take x[7] and [1].", [paris, france, { number: 7 }]],
    ["several of them, in order", webResults, "[10] and [3].", [paris, france, { number: 3 }, { number: 10 }]],
    ["a link whose text is a number", webResults, "See [9](https://example.org).", [paris, france]],
    ["an empty source list", [], "Paris [1].", [{ number: 1 }]],
    ["an uploaded file", [file, webResults[1]], "Yes [1][2].", [{ number: 1, title: "my notes.txt" }, france]],
    [
      "an uploaded file at a web address",
      [{ ...file, url: "https://files.example.net/a?signature=abc", is_attachment: true }],
      "Yes [1].",
      [{ number: 1, title: "my notes.txt" }],
    ],
    ["a file named by its address", [{ name: file.url, url: file.url }], "Yes [1].", [{ number: 1 }]],
    ["a result without an address", [{ name: "Paris" }], "Paris [1].", [{ number: 1, title: "Paris" }]],
  ];
  test.each(kept)("keeps the whole answer beside %s", (_what, results, answer, expected) => {
    const turn = turnOf({ blocks: [sources(results), text({ answer })] });
    expect(turn.answer).toBe(answer);
    expect(turn.sources).toEqual(expected as typeof turn.sources);
  });

  test("reads a turn that searched nothing, which records no source list, as one without sources", () => {
    const turn = turnOf({ blocks: recordedBlocks("let y = 1;", []) });
    expect([turn.answer, turn.sources]).toEqual(["let y = 1;", []]);
  });

  test("puts an answer together from every piece of every block, as Perplexity's page does", () => {
    const blocks = [text({ chunks: ["Part ", "one. "] }), text({ chunks: ["Part two."], answer: "Part two." })];
    expect(turnOf({ blocks }).answer).toBe("Part one. Part two.");
  });

  test("takes brackets in code for code, not for a source", () => {
    const answer = "Use `row[7]`:\n```js\nlist[9]\n```\n~~~\n[8]\n~~~\nDone [1].";
    expect(turnOf({ blocks: [sources([webResults[0]]), text({ answer })] })).toMatchObject({ answer });
  });

  test("shows no text of a turn that is not finished", () => {
    const blocks = [text({ answer: "Par" })];
    expect(turnOf({ status: "PENDING", blocks })).toMatchObject({ state: "answering", answer: "", sources: [] });
    expect(turnOf({ status: "BLOCKED", blocks: undefined })).toMatchObject({ state: "failed", error: "BLOCKED" });
  });

  /** A field that is gone or of another shape, and what the error says about it. */
  const unknown: [string, unknown, string][] = [
    ["no reply", undefined, "did not read as a success"],
    ["another status", { ...saved([]), status: "failed" }, "did not read as a success"],
    ["no turns", { status: "success" }, "turns is not a list"],
    ["a turn that is not a record", saved(["x"]), "turns holds something unknown"],
    ["no turn id", saved([entry({ backend_uuid: undefined })]), "turn's id is missing"],
    ["no question", saved([entry({ query_str: "" })]), "turn's question is missing"],
    ["no status", saved([entry({ status: undefined })]), "turn's status is missing"],
    ["a new status", saved([entry({ status: "PAUSED" })]), "turn's status is unknown"],
    ["an inherited status", saved([entry({ status: "constructor" })]), "turn's status is unknown"],
    ["no mode", saved([entry({ mode: undefined })]), "turn's mode is missing"],
    ["attachments that are no list", saved([entry({ attachments: "a.txt" })]), "attachments are not a list"],
    ["a nameless attachment", saved([entry({ attachments: [{}] })]), "attachment's name is missing"],
    ["no blocks", saved([entry({ blocks: undefined })]), "turn's answer is not a list"],
    ["no answer text", saved([entry({ blocks: [] })]), "no answer text"],
    ["an empty text block", saved([entry({ blocks: [{ intended_usage: "ask_text" }] })]), "text block is empty"],
    [
      "an answer that is still being written",
      saved([entry({ blocks: [text({ progress: "IN_PROGRESS", answer: "Par" })] })]),
      "answer is still being written",
    ],
    ["no word on whether it goes on", { ...saved([entry()]), next_cursor: undefined }, "does not say if it goes on"],
    ["a cursor that is not text", { ...saved([entry()]), next_cursor: 7 }, "does not say if it goes on"],
    ["another page and no way to it", { ...saved([entry()]), has_next_page: true }, "does not say where"],
    ["pieces that are not text", saved([entry({ blocks: [text({ chunks: [1] })] })]), "pieces are not text"],
    [
      "an answer split over blocks without pieces",
      saved([entry({ blocks: [text({ answer: "Part one." }), text({ answer: "Part two." })] })]),
      "split over several blocks",
    ],
    [
      "an answer in two versions",
      saved([entry({ blocks: [text({ chunks: ["Part one."], answer: "Part one. Part two." })] })]),
      "recorded in two versions",
    ],
    [
      "text beside the answer",
      saved([
        entry({ blocks: [text({ answer: "One." }), { intended_usage: "x", markdown_block: { answer: "Two." } }] }),
      ]),
      "text outside its main block",
    ],
    [
      "cited sources without a source list",
      saved([entry({ blocks: [text({ answer: "Paris [1][2]." })] })]),
      "cites [1], and its list of sources is missing",
    ],
    [
      "a source list that is not one",
      saved([entry({ blocks: [sources({}), text({ answer: "Paris." })] })]),
      "source list is not a list",
    ],
    [
      "sources in another place",
      saved([entry({ blocks: [{ sources_mode_block: { rows: webResults } }, text({ answer: "Paris." })] })]),
      "kept in an unknown place",
    ],
  ];
  test.each(unknown)("names what is wrong with %s", (_what, body, message) => {
    expect(() => readConversation(body)).toThrow("Perplexity's page may have changed");
    expect(() => readConversation(body)).toThrow(message);
  });

  test("reads a turn without the attachments field as one without files", () => {
    expect(turnOf({ attachments: undefined }).files).toEqual([]);
  });

  test("names attachments by file, whatever address they are stored at", () => {
    const attachments = ["https://files.example.net/a/b/my%20notes.txt?signature=abc"];
    expect(turnOf({ attachments }).files).toEqual(["my notes.txt"]);
  });

  test("lists conversations without Computer tasks, and says whether the list goes on", () => {
    const items = [
      { slug: "one-Ab12cd34", title: "One", mode: "copilot", last_query_datetime: "2026-12-26T01:02:03" },
      { slug: "task-Ab12cd34", title: "Task", mode: "asi" },
    ];
    const conversations = [{ id: "one-Ab12cd34", title: "One", updated: "2026-12-26T01:02:03.000Z" }];
    expect(readConversationList(listed(items, true))).toEqual({ conversations, more: true });
    expect(readConversationList(listed(items))).toEqual({ conversations, more: false });
    expect(readConversationList([])).toEqual({ conversations: [], more: false });
  });

  const item = { slug: "one-Ab12cd34", title: "One", mode: "copilot" };
  test.each([
    ["no list", { threads: [] }, "conversation list is not a list"],
    ["no id", listed([{ ...item, slug: undefined }]), "listed conversation's id is missing"],
    ["no title", listed([{ ...item, title: undefined }]), "listed conversation's title is missing"],
    ["no mode", listed([{ ...item, mode: undefined }]), "listed conversation's mode is missing"],
    ["no word on its end", [item], "does not say if it ends"],
  ] as [string, unknown, string][])("refuses a conversation list with %s", (_what, body, message) => {
    expect(() => readConversationList(body)).toThrow(message);
  });
});

test("a printed conversation tells an unfinished and a failed turn from an answer without text", () => {
  const { turns } = readConversation(
    saved([
      entry(),
      entry({ backend_uuid: "turn-2", status: "PENDING" }),
      entry({ backend_uuid: "turn-3", status: "FAILED", error_code: "RATE_LIMITED" }),
      entry({ backend_uuid: "turn-4", status: "FAILED" }),
    ]),
  );
  const printed = formatTranscript("perplexity", { conversation: conversationId, turns });
  expect(printed.match(/^\(.*\)$/gm)).toEqual(["(still answering)", "(failed: RATE_LIMITED)", "(failed)"]);
  const silent = { prompt: "Hi", answer: "", files: [], sources: [] };
  expect(formatTranscript("gemini", { conversation: "c_1", turns: [silent] })).toEndWith("## Gemini\n\n(no answer)");
});

test("a source without a web address is printed as such", () => {
  expect(formatSources([{ number: 1, title: "my notes.txt" }, { number: 5 }])).toBe(
    "Sources:\n[1] my notes.txt (no web address)\n[5] no source",
  );
});

describe("the check of a recorded turn", () => {
  const expected = { prompt: "What is the capital of France?", files: [] };

  test("accepts the turn that was sent, and refuses another prompt or a missing file", () => {
    expect(() => verifyTurn(turnOf(), expected)).not.toThrow();
    expect(() => verifyTurn(turnOf({ query_str: "What is the capital of" }), expected)).toThrow("another prompt");
    expect(() => verifyTurn(turnOf(), { ...expected, files: ["a.txt"] })).toThrow("did not record the attached file");
  });

  // The recorded names follow the way Perplexity was seen to rename files.
  const stored: [string, string, boolean][] = [
    ["été à la mer.txt", "ete-a-la-mer.txt", true],
    ["Đakovo 2_résumé (v1.0) & Co.txt", "Dakovo-2_resume-v1.0-Co.txt", true],
    ["日本語 メモ.txt", "Ri-Ben-Yu-memo.txt", true],
    ["日本語 メモ.txt", "Ri-Ben-Yu-memo.pdf", false],
    ["été à la mer.txt", "ete.txt", false],
    ["Đakovo 2.txt", "Dakovo-3.txt", false],
    ["prix 5€ m².txt", "prix-5EUR-m2.txt", true],
    ["5€.txt", "5EUR.pdf", false],
  ];
  test.each(stored)("compares the file %s with the recorded %s", (given, recorded, same) => {
    const verify = () => verifyTurn(turnOf({ attachments: [recorded] }), { ...expected, files: [given] });
    if (same) expect(verify).not.toThrow();
    else expect(verify).toThrow("did not record");
  });

  test("gives a Latin name its own record before a name compared by its extension", () => {
    const attachments = ["notes.txt", "Ri-Ben-Yu.txt"];
    expect(() =>
      verifyTurn(turnOf({ attachments }), { ...expected, files: ["日本語.txt", "notes.txt"] }),
    ).not.toThrow();
  });

  test("refuses a file the prompt did not name, and any mode but Search", () => {
    const attachments = ["https://files.example.net/a.txt", "https://files.example.net/secret.txt"];
    expect(() => verifyTurn(turnOf({ attachments }), { ...expected, files: ["a.txt"] })).toThrow(
      "recorded a file the prompt did not name",
    );
    expect(() => verifyTurn(turnOf({ attachments: ["a.txt"] }), { ...expected, files: ["a.txt"] })).not.toThrow();
    const twice = { ...expected, files: ["a.txt", "a.txt"] };
    expect(() => verifyTurn(turnOf({ attachments: ["a.txt", "b.txt"] }), twice)).toThrow("did not record");
    for (const overrides of [{ mode: "ASI" }, { search_mode: "RESEARCH" }, { mode: "new" }]) {
      expect(() => verifyTurn(turnOf(overrides), expected)).toThrow("not in Search");
    }
    expect(turnOf({ mode: "CONCISE", search_mode: "SEARCH" }).mode).toBe("basic");
  });

  test("refuses another model and a failed turn", () => {
    expect(() => verifyTurn(turnOf(), { ...expected, label: "GLM 5.3" })).toThrow("The turn used turbo, not GLM 5.3.");
    expect(() => verifyTurn(turnOf({ status: "FAILED", error_code: "OTHER" }), expected)).toThrow("(OTHER)");
  });

  test("gives a used-up allowance and an answer without sources their own codes", () => {
    const code = (run: () => void): unknown => {
      try {
        run();
      } catch (error) {
        return (error as { code?: unknown }).code;
      }
      return undefined;
    };
    expect(code(() => verifyTurn(turnOf({ status: "FAILED", error_code: "RATE_LIMITED" }), expected))).toBe(
      "PERPLEXITY_LIMIT_REACHED",
    );
    expect(code(() => requireGrounding({ ...turnOf(), sources: [] }, "x"))).toBe("PERPLEXITY_NOT_GROUNDED");
    expect(code(() => requireGrounding(turnOf(), "x"))).toBeUndefined();
  });
});

describe("Perplexity's models and allowance", () => {
  test("offers what the plan includes, under names --model takes", () => {
    const { labels, modes } = readModelIds(modelConfig);
    expect(readModels(modelConfig, readPlan(account))).toEqual([
      { model: "best", label: "Best", plan: "free", available: true },
      { model: "claude-sonnet-5.5", label: "Claude Sonnet 5.5", plan: "pro", available: true },
      { model: "claude-opus-5.5", label: "Claude Opus 5.5", plan: "max", available: false },
    ]);
    expect(labels.get("turbo")).toBe("Best");
    expect(modes.get("browser_model")).toBe("browser_agent");
    expect(labels.get("claude55sonnetthinking")).toBe("Claude Sonnet 5.5");
    expect(modelNameFromLabel(" GPT-6.2 Sol ")).toBe("gpt-6.2-sol");
  });

  const plan = (user: Record<string, unknown>) => readPlan({ user });
  test.each([
    ["max", { subscription_status: "active", subscription_tier: "enterprise_max" }],
    ["pro", { subscription_status: "trialing", subscription_tier: "pro" }],
    ["free", { subscription_status: "none", subscription_tier: "" }],
    ["free", { subscription_status: "canceled", subscription_tier: "pro" }],
  ])("reads the %s plan from %p", (expected, user) => {
    expect(plan(user)).toBe(expected);
  });

  const modes = rateLimit.modes;
  test.each([
    ["a missing plan", () => readPlan({}), "plan is missing"],
    [
      "the settings' billing period",
      () => readPlan({ subscription_status: "active", subscription_tier: "yearly" }),
      "plan is missing",
    ],
    ["a paid plan without its name", () => plan({ subscription_status: "active" }), "plan is missing"],
    ["an unknown plan", () => plan({ subscription_status: "active", subscription_tier: "gold" }), "unknown name"],
    ["no allowance", () => readUsage({}), "pro search allowance is missing"],
    ["half an allowance", () => readUsage({ modes: { ...modes, research: undefined } }), "deep research allowance"],
    [
      "an allowance without its number",
      () => readUsage({ modes: { ...modes, pro_search: { available: true, remaining_detail: { kind: "exact" } } } }),
      "pro search allowance is not a number",
    ],
    ["no model list", () => readModels({}, "pro"), "model list has another shape"],
    ["a nameless model", () => readModels({ ...modelConfig, search_config: [{}] }, "pro"), "an entry without a name"],
    [
      "a model for an unknown plan",
      () =>
        readModels(
          { ...modelConfig, search_config: [{ ...modelConfig.search_config[0], subscription_tier: "gold" }] },
          "pro",
        ),
      "names an unknown plan",
    ],
  ] as [string, () => unknown, string][])("names what is wrong with %s", (_what, run, message) => {
    expect(run).toThrow(message);
  });

  test("gives a number only where Perplexity does", () => {
    expect(readUsage(rateLimit)).toEqual([
      { kind: "pro search", available: true, remaining: 42 },
      { kind: "deep research", available: false },
    ]);
  });
});
