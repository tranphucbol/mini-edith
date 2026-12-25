import { formatSources } from "./citations.ts";
import type { GeminiTranscriptTurn } from "./turn.ts";

export interface GeminiTranscript {
  conversation: string;
  title?: string;
  turns: readonly GeminiTranscriptTurn[];
}

/** Renders a conversation as readable text: each prompt, its files, the answer, and its sources. */
export function formatGeminiTranscript(transcript: GeminiTranscript): string {
  const header = transcript.title ? `${transcript.title} (${transcript.conversation})` : transcript.conversation;
  const blocks = transcript.turns.map((turn) => {
    const lines = [`## You${turn.created ? ` · ${turn.created}` : ""}`, "", turn.prompt];
    if (turn.files.length > 0) lines.push("", `Files: ${turn.files.join(", ")}`);
    const model = turn.label ?? turn.modelName;
    lines.push("", `## Gemini${model ? ` · ${model}` : ""}`, "", turn.answer || "(no answer)");
    const sources = formatSources(turn.sources);
    if (sources) lines.push("", sources);
    return lines.join("\n");
  });
  return [`# ${header}`, ...blocks].join("\n\n");
}
