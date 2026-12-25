/**
 * The sources Gemini's Google Search tool consulted for one answer.
 *
 * The answer's Markdown carries no inline markers, so sources are numbered in the order Gemini recorded
 * them and printed under the answer in the same shape as ChatGPT's (decision 011).
 */

export interface GeminiSource {
  /** The number shown in the sources block as `[n]`. */
  number: number;
  title?: string;
  url: string;
}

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

/** Formats the sources block printed under an answer. Empty when nothing was consulted. */
export function formatSources(sources: readonly GeminiSource[]): string {
  if (sources.length === 0) return "";
  const lines = sources.map((source) => `[${source.number}] ${source.title ?? source.url}\n    ${source.url}`);
  return `Sources:\n${lines.join("\n")}`;
}
