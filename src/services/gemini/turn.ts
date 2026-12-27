import { splitPromptLines } from "@/browser/chatgpt.ts";
import { modelNameFromLabel } from "@/browser/gemini.ts";
import { MiniEdithError } from "@/core/errors.ts";
import { readSources, type GeminiSource } from "./citations.ts";

/**
 * Pure readers over Gemini's `hNvQHb` (one conversation's turns) and `MaZiqc` (conversation list) data,
 * and the check that a turn Gemini recorded is the turn mini-edith sent.
 *
 * Every index below was measured on the recorded fixtures under `test/services/gemini/fixtures/`; the
 * data is positional JSPB, so a reader that finds nothing where it expects a value yields `undefined`
 * rather than guessing from a neighbour.
 */

export interface GeminiTurn {
  conversation: string;
  /** The turn's response id, `r_<hex>`. */
  response: string;
  /** The answer candidate shown, `rc_<hex>`. */
  choice?: string;
  /** The response id this turn followed, when it continued an earlier one. */
  parent?: string;
  prompt: string;
  /** Names of the files attached to this turn itself, not ones earlier turns left in context. */
  files: string[];
  /** The mode id the turn asked for. */
  requestedMode?: string;
  /** The mode id Gemini answered with. */
  mode?: string;
  /** The mode's label, such as `3.8 Flash`. */
  label?: string;
  /** The model name, such as `gemini-3.8-flash`. */
  modelName?: string;
  answer: string;
  /** Whether Gemini marked the answer as a failure, such as "Something went wrong". */
  failed: boolean;
  sources: GeminiSource[];
  /** When the turn was recorded, as an ISO-8601 instant. */
  created?: string;
}

export type GeminiTranscriptTurn = GeminiTurn;

export interface GeminiConversationSummary {
  id: string;
  title: string;
  /** When the conversation last changed, as an ISO-8601 instant. */
  updated?: string;
}

export interface GeminiConversationPage {
  conversations: GeminiConversationSummary[];
  next?: string;
}

function at(value: unknown, ...path: number[]): unknown {
  let current = value;
  for (const index of path) {
    if (!Array.isArray(current)) return undefined;
    current = current[index];
  }
  return current;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function instant(value: unknown): string | undefined {
  const seconds = at(value, 0);
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return undefined;
  const nanos = at(value, 1);
  const millis = seconds * 1000 + (typeof nanos === "number" ? Math.floor(nanos / 1e6) : 0);
  const date = new Date(millis);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * Removes the file-citation markers Gemini stores in an answer, `[cite: 1]`, `[cite: 1, 2]` and
 * `[cite_start]`, which the page hides; search sources are carried separately.
 */
export function stripCitationMarkers(answer: string): string {
  return answer
    .replace(/\[cite_start\]/g, "")
    .replace(/ ?\[cite:\s*[\d,\s]*\]/g, "")
    .trim();
}

function fileNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((file) => at(file, 2)).filter((name): name is string => typeof name === "string" && name !== "");
}

function readTurn(raw: unknown): GeminiTurn | undefined {
  const conversation = text(at(raw, 0, 0));
  const response = text(at(raw, 0, 1));
  if (!conversation || !response) return undefined;
  const candidates = at(raw, 3, 0);
  const chosen = text(at(raw, 3, 3));
  const list: unknown[] = Array.isArray(candidates) ? (candidates as unknown[]) : [];
  const candidate = list.find((item) => at(item, 0) === chosen) ?? list[0];
  const status = at(candidate, 8, 0);
  const parent = text(at(raw, 1, 1));
  const choice = text(at(candidate, 0)) ?? chosen;
  const requestedMode = text(at(raw, 2, 4));
  const mode = text(at(raw, 3, 14)) ?? text(at(raw, 3, 17));
  const label = text(at(raw, 3, 21));
  const modelName = text(at(raw, 3, 31));
  const created = instant(at(raw, 4));
  return {
    conversation,
    response,
    ...(choice ? { choice } : {}),
    ...(parent ? { parent } : {}),
    prompt: text(at(raw, 2, 0, 0)) ?? "",
    files: fileNames(at(raw, 2, 0, 4, 0, 3)),
    ...(requestedMode ? { requestedMode } : {}),
    ...(mode ? { mode } : {}),
    ...(label ? { label } : {}),
    ...(modelName ? { modelName } : {}),
    answer: stripCitationMarkers(text(at(candidate, 1, 0)) ?? ""),
    failed: status !== undefined && status !== 2,
    sources: readSources(candidate),
    ...(created ? { created } : {}),
  };
}

/** Reads a conversation's turns, oldest first; the RPC itself returns them newest first. */
export function readTurns(inner: unknown): GeminiTurn[] {
  const raw = at(inner, 0);
  if (!Array.isArray(raw)) return [];
  return raw
    .map(readTurn)
    .filter((turn): turn is GeminiTurn => turn !== undefined)
    .reverse();
}

export function readConversationPage(inner: unknown): GeminiConversationPage {
  const raw = at(inner, 2);
  const conversations: GeminiConversationSummary[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const id = text(at(item, 0));
    if (!id) continue;
    const updated = instant(at(item, 5));
    conversations.push({ id, title: text(at(item, 1)) ?? "(untitled)", ...(updated ? { updated } : {}) });
  }
  const next = text(at(inner, 1));
  return { conversations, ...(next ? { next } : {}) };
}

export interface ExpectedTurn {
  prompt: string;
  /** The model name the turn had to use, as `modelNameFromLabel` derives it. */
  model: string;
  /** The mode id of the picker entry the turn went out with. */
  modeId: string;
  files: readonly string[];
  /** The conversation the turn had to continue, when it was a follow-up. */
  conversation?: string;
}

/**
 * Reduces text to its letters and digits, discarding everything the composer is free to rewrite.
 *
 * The composer is a markdown editor, and every rewrite measured on the live site is punctuation it
 * added: a line beginning `- ` became a real list and gained a blank line above it, a literal marker
 * left inside that list came back escaped as `\-`, and a bare URL was auto-linked into
 * `[url](url)`. Comparing letters alone survives all three, while still seeing text that went missing.
 */
function letters(text: string): string {
  // Gemini's composer composes decomposed letters, so an `e` with a separate accent comes back as `é`.
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/** How much of a prompt's tail must be found before it counts as delivered. */
const tailLetters = 80;

/** The share of a prompt's letters that must arrive, in percent, before the shortfall counts as loss. */
const coverageFloor = 90;

/**
 * Describes how a prompt arrived incomplete, or `undefined` when nothing was lost.
 *
 * Equality is the wrong test and cost two prompts on the live site to learn: the composer's markdown rewrites
 * change the text legitimately, so demanding it back verbatim rejected prompts that had arrived whole.
 * The asymmetry worth leaning on is that rewriting only ever *adds* punctuation, while the bug this
 * guards *removes* text — the newline-as-Enter bug submitted line one as its own turn and left every
 * later line in a message nobody read.
 *
 * So the tail is checked first, because that is precisely what a premature send loses, and a coverage
 * floor catches a middle that fell out while the ending still arrived.
 */
export function promptLoss(requested: string, recorded: string): string | undefined {
  const lines = splitPromptLines(requested)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const sent = letters(requested);
  if (sent === "") return undefined;
  const arrived = letters(recorded);
  const last = lines.at(-1) ?? "";
  const tail = letters(last).slice(-tailLetters);
  if (tail !== "" && !arrived.includes(tail)) {
    return `its last line never arrived, ${JSON.stringify(last.slice(-120))}`;
  }
  const covered = Math.floor((arrived.length / sent.length) * 100);
  if (covered < coverageFloor) return `only ${covered}% of its characters arrived`;
  return undefined;
}

/**
 * Throws unless `turn` is the turn mini-edith sent, as Gemini recorded it.
 *
 * Each check compares against the stored record rather than the page, because the page shows what was
 * typed even when what was sent differs: a prompt cut short, a chip that never uploaded, a picker click
 * that landed on another mode.
 */
export function verifyTurn(turn: GeminiTurn, expected: ExpectedTurn): void {
  const loss = promptLoss(expected.prompt, turn.prompt);
  if (loss !== undefined) {
    throw new MiniEdithError("UPSTREAM_ERROR", `prompt was not sent as typed: ${loss}`, { area: "gemini" });
  }
  if (expected.conversation !== undefined && turn.conversation !== expected.conversation) {
    throw new MiniEdithError("UPSTREAM_ERROR", `turn did not continue ${expected.conversation}`, { area: "gemini" });
  }
  for (const name of expected.files) {
    if (!turn.files.includes(name)) {
      throw new MiniEdithError("UPSTREAM_ERROR", `file ${name} was not attached`, { area: "gemini" });
    }
  }
  // The mode id decides when Gemini recorded one matching the picker's; an entry such as `argon` carries
  // an id the record does not repeat, so the recorded label's name decides then.
  const used = turn.mode ?? turn.requestedMode;
  const sameName = turn.label !== undefined && modelNameFromLabel(turn.label) === expected.model;
  if (used !== expected.modeId && !sameName) {
    throw new MiniEdithError("UPSTREAM_ERROR", `turn did not use model ${expected.model}`, { area: "gemini" });
  }
  if (turn.failed) {
    throw new MiniEdithError("UPSTREAM_ERROR", `Gemini failed to answer: ${turn.answer || "(no text)"}`, {
      area: "gemini",
    });
  }
}

/**
 * Throws unless the answer consulted Google Search.
 *
 * Gemini has no control that forces a search, so `--search` asserts the outcome instead of the request.
 */
export function requireGrounding(turn: GeminiTurn): void {
  if (turn.sources.length === 0) {
    throw new MiniEdithError(
      "GEMINI_NOT_GROUNDED",
      `answer was not grounded in search; read it with: mini-edith gemini read ${turn.conversation}`,
      { area: "gemini" },
    );
  }
}
