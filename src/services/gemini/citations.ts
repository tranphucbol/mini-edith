import type { AssistantSource } from "@/services/assistant/sources.ts";

/**
 * The sources Gemini's Google Search tool consulted for one answer.
 *
 * The answer's Markdown carries no inline markers, so sources are numbered in the order Gemini recorded
 * them and printed under the answer in the same shape as ChatGPT's (decision 011).
 */

export type GeminiSource = AssistantSource;

export { formatSources } from "@/services/assistant/sources.ts";

function at(value: unknown, ...path: number[]): unknown {
  let current = value;
  for (const index of path) {
    if (!Array.isArray(current)) return undefined;
    current = current[index];
  }
  return current;
}

/**
 * Reads the sources out of one answer candidate.
 *
 * Candidate field 37 holds the tool calls, each `[[""], label, toolName, icon, [], label, "", results]`, and
 * each result is `[favicon, url, title, ...]`. A page cited by two searches keeps one number.
 */
export function readSources(candidate: unknown): GeminiSource[] {
  const tools = at(candidate, 37, 1);
  if (!Array.isArray(tools)) return [];
  const sources: GeminiSource[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    const results = at(tool, 7);
    if (!Array.isArray(results)) continue;
    for (const result of results) {
      const url = at(result, 1);
      if (typeof url !== "string" || !/^https?:\/\//.test(url) || seen.has(url)) continue;
      seen.add(url);
      const title = at(result, 2);
      sources.push({
        number: sources.length + 1,
        ...(typeof title === "string" && title !== "" ? { title } : {}),
        url,
      });
    }
  }
  return sources;
}
