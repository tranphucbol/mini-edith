import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  decodeBatchexecute,
  listConversationsPayload,
  listConversationsRpc,
  readConversationPayload,
  readConversationRpc,
} from "@/services/gemini/batchexecute.ts";
import { formatSources } from "@/services/gemini/citations.ts";
import {
  base64Bytes,
  decodeFrames,
  encodeFrame,
  geminiProtocolVersion,
  parseConversationId,
  parseRequest,
} from "@/services/gemini/protocol.ts";
import { formatGeminiTranscript } from "@/services/gemini/transcript.ts";
import {
  promptLoss,
  readConversationPage,
  readTurns,
  requireGrounding,
  stripCitationMarkers,
  verifyTurn,
} from "@/services/gemini/turn.ts";
import { MiniEdithError } from "@/core/errors.ts";

const fixture = (name: string): string => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");

const pong = fixture("read-pong.txt");
const fileAndSearch = fixture("read-file-and-search.txt");
const list = fixture("list.txt");

function envelope(rpc: string, inner: unknown): string {
  const line = JSON.stringify([["wrb.fr", rpc, JSON.stringify(inner), null, null, null, "generic"]]);
  return `)]}'\n\n${line.length}\n${line}\n`;
}

function caught(body: () => unknown): MiniEdithError {
  try {
    body();
  } catch (error) {
    if (error instanceof MiniEdithError) return error;
    throw error;
  }
  throw new Error("expected a MiniEdithError");
}

describe("Gemini batchexecute", () => {
  test("encodes the payloads the web app sends", () => {
    expect(readConversationPayload("c_a100000000000002")).toEqual([
      "c_a100000000000002",
      10,
      null,
      1,
      [0],
      [4],
      null,
      1,
    ]);
    expect(listConversationsPayload(25)).toEqual([25, null, [null, null, 1, null, null, null, null, null, null, 1]]);
    expect(listConversationsPayload(5, "token")).toEqual([
      5,
      "token",
      [null, null, 1, null, null, null, null, null, null, 1],
    ]);
  });

  test("decodes the recorded envelope's inner payload", () => {
    const inner = decodeBatchexecute(pong, readConversationRpc);

    expect(Array.isArray(inner)).toBe(true);
  });

  test("names the RPC when its entry is missing", () => {
    expect(caught(() => decodeBatchexecute(pong, listConversationsRpc)).message).toBe(
      "Gemini MaZiqc returned no answer",
    );
  });

  test("turns a known account status into its typed failure", () => {
    const signedOut = `)]}'\n\n60\n${JSON.stringify([["wrb.fr", "hNvQHb", null, null, null, [1016], "generic"]])}\n`;
    const limit = `)]}'\n\n60\n${JSON.stringify([["wrb.fr", "hNvQHb", null, null, null, [1037], "generic"]])}\n`;
    const unknown = `)]}'\n\n60\n${JSON.stringify([["wrb.fr", "hNvQHb", null, null, null, [3], "generic"]])}\n`;

    expect(caught(() => decodeBatchexecute(signedOut, "hNvQHb")).code).toBe("GEMINI_SIGNED_OUT");
    expect(caught(() => decodeBatchexecute(limit, "hNvQHb")).message).toBe("Gemini usage limit reached");
    expect(caught(() => decodeBatchexecute(unknown, "hNvQHb")).message).toBe("Gemini hNvQHb returned no data");
  });
});

describe("Gemini turns", () => {
  test("reads a single turn with its model", () => {
    const [turn] = readTurns(decodeBatchexecute(pong, readConversationRpc));

    expect(turn).toMatchObject({
      conversation: "c_a100000000000002",
      response: "r_b200000000000003",
      choice: "rc_c300000000000005",
      prompt: "Reply with the word pong",
      files: [],
      requestedMode: "56fdd199312815e2",
      mode: "56fdd199312815e2",
      label: "3.8 Flash",
      modelName: "gemini-3.8-flash",
      answer: "pong",
      failed: false,
      sources: [],
    });
    expect(turn?.parent).toBeUndefined();
    expect(turn?.created).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  test("reads turns oldest first, with this turn's files and its search sources", () => {
    const turns = readTurns(decodeBatchexecute(fileAndSearch, readConversationRpc));

    expect(turns).toHaveLength(2);
    const [first, second] = turns;
    // The record says "zebra-42[cite: 1]."; the marker points into the file and the page hides it.
    expect(first).toMatchObject({
      conversation: "c_a100000000000001",
      prompt: "What is the secret word in the attached file? Answer in one line.",
      files: ["note.txt"],
      answer: "The secret word is zebra-42.",
      mode: "8c46e95b1a07cecc",
      modelName: "gemini-3.5-flash-lite",
      sources: [],
    });
    expect(second?.files).toEqual([]);
    expect(second?.parent).toBe("r_b200000000000002");
    expect(second?.answer.startsWith("The latest Node.js Long-Term Support (LTS) release is **Node.js 26.13.0**")).toBe(
      true,
    );
    expect(second?.sources).toHaveLength(7);
    expect(second?.sources[0]).toEqual({
      number: 1,
      title: "Node.js 26 LTS arrives on October 28, 2026 - SDX Development",
      url: "https://sdx-development.com/en/news/web-development/node-js-26-lts-new-features-migration-october-2026",
    });
    expect(second?.sources.map((source) => source.number)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  test("strips every file-citation marker form", () => {
    expect(stripCitationMarkers("[cite_start]A fact [cite: 1, 3]. Another[cite: 2].")).toBe("A fact. Another.");
  });

  test("marks a failed candidate", () => {
    const inner = decodeBatchexecute(pong, readConversationRpc) as unknown[][][][];
    const candidate = inner[0][0][3][0] as unknown[][];
    candidate[0][8] = [1];

    expect(readTurns(inner)[0]?.failed).toBe(true);
  });

  test("reads a list page and its next token", () => {
    const page = readConversationPage(decodeBatchexecute(list, listConversationsRpc));

    expect(page.next).toBe("NEXT_PAGE_TOKEN");
    expect(page.conversations.map((conversation) => conversation.id)).toEqual([
      "c_a100000000000001",
      "c_a100000000000003",
      "c_a100000000000004",
    ]);
    expect(page.conversations[0]).toMatchObject({ title: "Searching for the Secret Word" });
    expect(page.conversations[0]?.updated).toMatch(/^2026-/);
  });

  test("reads an empty list page", () => {
    expect(readConversationPage(decodeBatchexecute(envelope("MaZiqc", [null, null, []]), "MaZiqc"))).toEqual({
      conversations: [],
    });
  });
});

describe("Gemini turn verification", () => {
  const [turn] = readTurns(decodeBatchexecute(pong, readConversationRpc));
  const expected = { prompt: "Reply with the word pong", model: "flash", modeId: "56fdd199312815e2", files: [] };

  test("accepts the turn mini-edith sent", () => {
    expect(() => verifyTurn(turn, expected)).not.toThrow();
    expect(() => verifyTurn(turn, { ...expected, conversation: "c_a100000000000002" })).not.toThrow();
  });

  test("refuses a turn that differs from what was sent", () => {
    expect(() =>
      verifyTurn(turn, { ...expected, prompt: "Reply with the word pong, then explain table tennis" }),
    ).toThrow("prompt was not sent as typed");
    expect(() => verifyTurn(turn, { ...expected, conversation: "c_0000000000000000" })).toThrow(
      "turn did not continue c_0000000000000000",
    );
    expect(() => verifyTurn(turn, { ...expected, files: ["note.txt"] })).toThrow("file note.txt was not attached");
    expect(() => verifyTurn(turn, { ...expected, model: "pro", modeId: "e6fa609c3fa255c0" })).toThrow(
      "turn did not use model pro",
    );
    expect(() => verifyTurn(turn, { ...expected, modeId: "argon" })).not.toThrow();
    expect(() => verifyTurn(turn, { ...expected, model: "argon", modeId: "argon" })).toThrow(
      "turn did not use model argon",
    );
    expect(() => verifyTurn({ ...turn, failed: true, answer: "Sorry, something went wrong" }, expected)).toThrow(
      "Gemini failed to answer: Sorry, something went wrong",
    );
  });

  test("does not refuse an answered turn for a loss under a tenth, away from the end", () => {
    // Known, and left as it is: how Gemini records links, lists, and chips is not proved.
    const prompt = `${"word ".repeat(500)}end`;
    expect(() => verifyTurn({ ...turn, prompt: prompt.replace("word", "wrd") }, { ...expected, prompt })).not.toThrow();
  });

  test("requires search sources only when asked", () => {
    const error = caught(() => requireGrounding(turn));

    expect(error.code).toBe("GEMINI_NOT_GROUNDED");
    expect(error.message).toBe(
      "answer was not grounded in search; read it with: mini-edith gemini read c_a100000000000002",
    );
    const grounded = readTurns(decodeBatchexecute(fileAndSearch, readConversationRpc))[1];
    expect(() => requireGrounding(grounded)).not.toThrow();
  });
});

describe("Gemini output", () => {
  test("formats sources and transcripts", () => {
    const turns = readTurns(decodeBatchexecute(fileAndSearch, readConversationRpc));

    expect(formatSources(turns[1].sources.slice(0, 1))).toBe(
      "Sources:\n[1] Node.js 26 LTS arrives on October 28, 2026 - SDX Development\n" +
        "    https://sdx-development.com/en/news/web-development/node-js-26-lts-new-features-migration-october-2026",
    );
    const transcript = formatGeminiTranscript({
      conversation: "c_a100000000000001",
      title: "Searching for the Secret Word",
      turns,
    });
    expect(transcript).toContain("# Searching for the Secret Word (c_a100000000000001)");
    expect(transcript).toContain("Files: note.txt");
    expect(transcript).toContain("The secret word is zebra-42.");
    expect(transcript).toContain("Sources:");
  });
});

describe("Gemini daemon protocol", () => {
  const prompt = { kind: "prompt", version: geminiProtocolVersion, prompt: "hi" };

  test("normalizes conversation ids", () => {
    expect(parseConversationId("c_a100000000000001")).toBe("c_a100000000000001");
    expect(parseConversationId("a100000000000001")).toBe("c_a100000000000001");
    expect(() => parseConversationId("https://gemini.google.com/app/5e47")).toThrow("Invalid Gemini conversation id");
  });

  test("keeps the selected model unless one is named, and refuses a malformed name", () => {
    expect(parseRequest(prompt)).toMatchObject({ files: [], search: false });
    expect(parseRequest(prompt)).not.toHaveProperty("model");
    expect(parseRequest({ ...prompt, model: "Flash-Lite" })).toMatchObject({ model: "flash-lite" });
    expect(parseRequest({ ...prompt, model: "hydrogen" })).toMatchObject({ model: "hydrogen" });
    expect(() => parseRequest({ ...prompt, model: "3.5 flash" })).toThrow("Invalid Gemini model");
    expect(() => parseRequest({ ...prompt, model: "" })).toThrow("Invalid Gemini model");
  });

  test("validates attachments before anything is sent", () => {
    const data = Buffer.from("secret").toString("base64");
    expect(base64Bytes(data)).toBe(6);
    expect(parseRequest({ ...prompt, files: [{ name: "a.txt", data }] })).toMatchObject({
      files: [{ name: "a.txt", data }],
    });
    expect(() => parseRequest({ ...prompt, files: [{ name: "../a.txt", data }] })).toThrow("Invalid file name");
    expect(() => parseRequest({ ...prompt, files: [{ name: "a.txt", data: "" }] })).toThrow("File a.txt is empty");
    const many = Array.from({ length: 11 }, (_, index) => ({ name: `${index}.txt`, data }));
    expect(() => parseRequest({ ...prompt, files: many })).toThrow("At most 10 files");
  });

  test("refuses --new with --continue and a stale protocol, but not status or stop", () => {
    expect(() => parseRequest({ ...prompt, fresh: true, follow: true })).toThrow(
      "--new and --continue cannot be combined",
    );
    expect(parseRequest({ ...prompt, follow: "a100000000000001" })).toMatchObject({ follow: "c_a100000000000001" });
    // Version 3 is release 0.1.0, whose daemon could still send a prompt that is not whole.
    expect(() => parseRequest({ ...prompt, version: 3 })).toThrow("this mini-edith speaks 3");
    expect(() => parseRequest({ ...prompt, version: geminiProtocolVersion + 1 })).toThrow(
      "Restart it: mini-edith gemini stop && mini-edith gemini serve",
    );
    expect(() => parseRequest({ kind: "status", version: 0 })).not.toThrow();
    expect(() => parseRequest({ kind: "stop" })).not.toThrow();
    expect(() => parseRequest({ kind: "list", version: geminiProtocolVersion, limit: 101 })).toThrow("limit must be");
  });

  test("keeps a partial frame across reads", () => {
    const first = decodeFrames(`${encodeFrame({ kind: "stop" })}{"kind":"sta`);

    expect(first.frames).toEqual([{ kind: "stop" }]);
    expect(decodeFrames(`${first.rest}tus"}\n`).frames).toEqual([{ kind: "status" }]);
  });
});

describe("Gemini prompt loss", () => {
  test("a prompt that arrived whole reports no loss", () => {
    expect(promptLoss("alpha\r\nbeta", "alpha\nbeta")).toBeUndefined();
  });

  test("a blank line carries no content, so dropping it is not loss", () => {
    expect(promptLoss("alpha\n\nbeta", "alpha\nbeta")).toBeUndefined();
    const accented = "Réponds en français, señor";
    expect(promptLoss(accented.normalize("NFD"), accented.normalize("NFC"))).toBeUndefined();
  });

  test("truncation at the first newline is reported as a lost tail", () => {
    expect(promptLoss("alpha\nbeta\ngamma", "alpha")).toMatch(/last line never arrived/);
  });

  /**
   * Measured against production. `- second bullet` came back as `\- second bullet` inside a list the
   * composer auto-formatted, a blank line appeared above that list, and the numbered marker doubled. The
   * prompt arrived whole, so none of it may read as loss.
   */
  test("the composer's markdown rewrites are not loss", () => {
    const requested = "Reply with only the word OK.\n- first bullet\n- second bullet\n\n1. first item\n2. second item";
    const recorded =
      "Reply with only the word OK.\n\n- first bullet\n- \\- second bullet\n\n1. first item\n2. 2\\. second item";
    expect(promptLoss(requested, recorded)).toBeUndefined();
  });

  /**
   * Also measured against production, and the false positive that rejected a delivered research prompt:
   * the composer auto-links a bare URL, so the address appears twice and no per-line substring of the
   * original survives.
   */
  test("an auto-linked URL is not loss", () => {
    const requested = "- GET https://api.getpostman.com/collections/{uid} returns v2.1.0.\nGive direct URLs.";
    const recorded =
      "- GET [https://api.getpostman.com/collections/{uid}](https://api.getpostman.com/collections/{uid}) returns v2.1.0.\nGive direct URLs.";
    expect(promptLoss(requested, recorded)).toBeUndefined();
  });

  test("a middle that fell out is reported even though the tail arrived", () => {
    expect(promptLoss("alpha\nbeta gamma delta\nepsilon", "alpha\nepsilon")).toMatch(/of its characters arrived/);
  });
});
