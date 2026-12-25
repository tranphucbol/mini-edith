import { MiniEdithError } from "@/core/errors.ts";

/**
 * Gemini's `batchexecute` envelope: the read side of the web app, called from inside the held page.
 *
 * The page sends turns over a WebChannel whose protobuf bodies mini-edith deliberately does not parse; it reads
 * every turn back through `hNvQHb` instead, which records the prompt, files, mode, model, answer, and
 * sources Gemini actually stored. See docs/decisions/019_gemini_prompting.md.
 */

export const readConversationRpc = "hNvQHb";
export const listConversationsRpc = "MaZiqc";

/** The payload the web app sends to read a conversation's latest turns, newest first. */
export function readConversationPayload(conversation: string, turns = 10): unknown {
  return [conversation, turns, null, 1, [0], [4], null, 1];
}

/** The payload the web app sends to list conversations, with the page token of a later page. */
export function listConversationsPayload(limit: number, pageToken?: string): unknown {
  return [limit, pageToken ?? null, [null, null, 1, null, null, null, null, null, null, 1]];
}

/** Account status codes the envelope carries in place of data. */
const statusMessages: Record<number, { code: "GEMINI_SIGNED_OUT" | "UPSTREAM_ERROR"; message: string }> = {
  1016: { code: "GEMINI_SIGNED_OUT", message: "Gemini is not signed in. Run: mini-edith gemini auth" },
  1037: { code: "UPSTREAM_ERROR", message: "Gemini usage limit reached" },
  1060: { code: "UPSTREAM_ERROR", message: "Gemini is not available from this network/region" },
};

function envelopeEntries(body: string): unknown[] {
  const entries: unknown[] = [];
  const text = body.startsWith(")]}'") ? body.slice(4) : body;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("[")) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) entries.push(...(parsed as unknown[]));
    } catch {
      // A length prefix or a partial chunk; the data entry is always one whole line.
    }
  }
  return entries;
}

function findStatus(value: unknown, depth = 0): number | undefined {
  if (typeof value === "number" && value in statusMessages) return value;
  if (!Array.isArray(value) || depth > 4) return undefined;
  for (const item of value) {
    const found = findStatus(item, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Returns the parsed inner payload of `rpc`'s `wrb.fr` entry.
 *
 * An entry without data carries a status instead; a known one becomes its typed failure, and anything else
 * is reported with the RPC's name rather than guessed at.
 */
export function decodeBatchexecute(body: string, rpc: string): unknown {
  const entries = envelopeEntries(body);
  const entry = entries.find(
    (item): item is unknown[] => Array.isArray(item) && item[0] === "wrb.fr" && item[1] === rpc,
  );
  if (!entry) throw new MiniEdithError("UPSTREAM_ERROR", `Gemini ${rpc} returned no answer`, { area: "gemini" });
  if (typeof entry[2] === "string") {
    try {
      return JSON.parse(entry[2]) as unknown;
    } catch (error) {
      throw new MiniEdithError("UPSTREAM_ERROR", `Gemini ${rpc} returned unreadable data`, {
        area: "gemini",
        cause: error,
      });
    }
  }
  const status = findStatus(entry.slice(3));
  if (status !== undefined) {
    const known = statusMessages[status];
    if (known) throw new MiniEdithError(known.code, known.message, { area: "gemini" });
  }
  throw new MiniEdithError("UPSTREAM_ERROR", `Gemini ${rpc} returned no data`, { area: "gemini" });
}
