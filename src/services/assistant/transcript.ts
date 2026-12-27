import { areaTitles, type JobArea } from "./jobs.ts";
import { formatSources, type NumberedSource } from "./sources.ts";

export interface AssistantTranscript {
  conversation: string;
  title?: string;
  turns: readonly {
    prompt: string;
    answer: string;
    created?: string;
    files: readonly string[];
    label?: string;
    modelName?: string;
    sources: readonly NumberedSource[];
    /** Given by an area that tells an unfinished or failed turn from one without text. */
    state?: "answering" | "done" | "failed";
    error?: string;
  }[];
}

/** Renders a conversation as readable text: each prompt, its files, the answer, and its sources. */
export function formatTranscript(area: JobArea, transcript: AssistantTranscript): string {
  const header = transcript.title ? `${transcript.title} (${transcript.conversation})` : transcript.conversation;
  const blocks = transcript.turns.map((turn) => {
    const lines = [`## You${turn.created ? ` · ${turn.created}` : ""}`, "", turn.prompt];
    if (turn.files.length > 0) lines.push("", `Files: ${turn.files.join(", ")}`);
    const model = turn.label ?? turn.modelName;
    lines.push("", `## ${areaTitles[area]}${model ? ` · ${model}` : ""}`, "", turn.answer || withoutAnswer(turn));
    const sources = formatSources(turn.sources);
    if (sources) lines.push("", sources);
    return lines.join("\n");
  });
  return [`# ${header}`, ...blocks].join("\n\n");
}

function withoutAnswer({ state, error }: AssistantTranscript["turns"][number]): string {
  if (state === "answering") return "(still answering)";
  if (state === "failed") return `(failed${error === undefined ? "" : `: ${error}`})`;
  return "(no answer)";
}
