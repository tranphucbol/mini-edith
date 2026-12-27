import { formatTranscript, type AssistantTranscript } from "@/services/assistant/transcript.ts";

export type GeminiTranscript = AssistantTranscript;

/** Renders a conversation as readable text: each prompt, its files, the answer, and its sources. */
export function formatGeminiTranscript(transcript: GeminiTranscript): string {
  return formatTranscript("gemini", transcript);
}
