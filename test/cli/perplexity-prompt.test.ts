import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runApplication } from "@/cli/application.ts";
import { chromiumImportSupported } from "@/core/session/chromium-profile.ts";
import { PerplexityDaemon, type PerplexitySession } from "@/services/perplexity/daemon.ts";
import {
  account,
  conversationId,
  entry,
  listed,
  modelConfig,
  rateLimit,
  saved,
} from "../services/perplexity/records.ts";
import { dependencies, testConfig } from "./harness.ts";

let directory: string;
let daemon: PerplexityDaemon | undefined;
let answers: Record<string, unknown>[];
let asked: string[];
let list: unknown[];
let notes: string[];

const session: PerplexitySession = {
  started: async () => true,
  signedIn: async () => true,
  challenged: async () => false,
  headless: () => true,
  open: async () => undefined,
  ask: async (prompt) => {
    asked.push(prompt);
    return { conversation: conversationId, elapsedMs: 7 };
  },
  read: async (read) => {
    if (read.kind === "account") return account;
    if (read.kind === "models") return modelConfig;
    if (read.kind === "usage") return rateLimit;
    return read.kind === "conversation" ? saved(answers) : list;
  },
};

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "mini-edith-pplx-cli-"));
  answers = [entry()];
  asked = [];
  list = [];
  notes = [];
  daemon = undefined;
});
afterEach(async () => {
  await daemon?.close();
  await rm(directory, { recursive: true, force: true });
});

const socketPath = () => join(directory, "d.sock");

async function listen(): Promise<void> {
  daemon = new PerplexityDaemon({ socketPath: socketPath(), session, sleep: async () => undefined });
  await daemon.listen();
}

async function run(args: string[]): Promise<string> {
  const lines: string[] = [];
  const base = dependencies();
  await runApplication(["perplexity", ...args], {
    ...base,
    loadConfig: () => ({
      ...testConfig,
      perplexitySocket: socketPath(),
      perplexityProfile: join(directory, "perplexity-browser"),
    }),
    writeError: (message) => void notes.push(message),
    renderOutput: (value, json) => void lines.push(json || typeof value !== "string" ? JSON.stringify(value) : value),
  });
  return lines.join("\n");
}

describe("mini-edith perplexity", () => {
  test("prints the answer with its sources, and as JSON with the job and the conversation", async () => {
    await listen();
    const question = "What is the capital of France?";
    expect(await run(["prompt", question])).toBe(
      [
        "Paris [1][2].",
        "",
        "Sources:",
        "[1] Paris",
        "    https://example.org/paris",
        "[2] France",
        "    https://example.com/france",
      ].join("\n"),
    );
    expect(JSON.parse(await run(["prompt", question, "--json"]))).toMatchObject({
      job: expect.stringMatching(/^j_[0-9a-f]{16}$/),
      response: "Paris [1][2].",
      sources: [{ number: 1 }, { number: 2 }],
      model: "best",
      mode: "pro",
      conversation: conversationId,
    });
    expect(asked).toEqual([question, question]);
  });

  test("says so when an answer names no source", async () => {
    answers = [entry({ blocks: [{ intended_usage: "ask_text", markdown_block: { answer: "Paris." } }] })];
    await listen();
    expect(await run(["prompt", "What is the capital of France?"])).toBe("Paris.\n\nSources: none");
  });

  test("lists conversations, with a note beside them when the list was cut short", async () => {
    await listen();
    const own = { slug: conversationId, title: "Capital of France", mode: "copilot" };
    list = listed([own]);
    expect(JSON.parse(await run(["list", "--json"]))).toEqual([
      { id: conversationId, title: "Capital of France", updated: "" },
    ]);
    expect(notes).toEqual([]);
    list = listed([{ ...own, mode: "asi" }], true);
    expect(await run(["list", "--json"])).toBe("[]");
    expect(notes).toEqual([
      "mini-edith stopped reading before the end of the list, so older conversations may be missing.",
    ]);
  });

  test("says in its status whether the browser is headless", async () => {
    expect(JSON.parse(await run(["status", "--json"]))).toMatchObject({ running: false, headless: "" });
    await listen();
    expect(JSON.parse(await run(["status", "--json"]))).toMatchObject({ running: true, headless: true });
  });

  test("shows the plan's models and what is left", async () => {
    await listen();
    expect(JSON.parse(await run(["usage", "--json"]))).toEqual([
      { kind: "pro search", available: true, remaining: 42, plan: "pro" },
      { kind: "deep research", available: false, remaining: "", plan: "pro" },
    ]);
    expect(await run(["models"])).toContain("claude-sonnet-5.5");
  });

  test("refuses unusable input before it reaches the daemon", async () => {
    await listen();
    await writeFile(join(directory, "empty.txt"), "");
    await expect(run(["prompt"])).rejects.toThrow("requires the prompt text");
    await expect(run(["prompt", "x", "--new", "--continue"])).rejects.toThrow("cannot be combined");
    await expect(run(["prompt", "x", "--file", join(directory, "empty.txt")])).rejects.toThrow("is empty");
    await expect(run(["prompt", "x".repeat(40_001)])).rejects.toThrow("Nothing was sent");
    await expect(run(["read", "x/../../y"])).rejects.toThrow("Invalid Perplexity conversation id");
    expect(asked).toEqual([]);
  });

  test("names the missing daemon, and does not open a profile the daemon holds", async () => {
    await expect(run(["prompt", "x"])).rejects.toThrow("mini-edith perplexity serve is not running");
    await listen();
    await expect(run(["auth"])).rejects.toThrow("holds the profile");
    // An empty folder in place of a browser's own, so that nothing of the user's is read whatever happens.
    const source = ["--from", "brave", "--dir", directory];
    await expect(run(["import-session", ...source, "--confirm"])).rejects.toThrow(
      chromiumImportSupported() ? "holds the profile" : "macOS",
    );
  });
});
