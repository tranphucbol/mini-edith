import {
  assistantJobCalls,
  callAssistant,
  notRunningMessage as assistantNotRunningMessage,
  requestAssistant,
  type AssistantClientOptions,
  type AssistantWaitOptions,
} from "@/services/assistant/client.ts";
import {
  geminiProtocolVersion,
  type GeminiReply,
  type GeminiRequest,
  type PromptReply,
  type PromptRequest,
  type StoredPromptRequest,
} from "./protocol.ts";

export { replyBudgetMs } from "@/services/assistant/client.ts";

export type GeminiClientOptions = AssistantClientOptions;
export type GeminiWaitOptions = AssistantWaitOptions<StoredPromptRequest, PromptReply>;

/** Where a backgrounded Gemini daemon's own output goes, under the data root. */
export const geminiLogName = "gemini.log";

export const notRunningMessage = assistantNotRunningMessage("gemini");

/** Sends one request to the Gemini daemon and returns its single reply, without touching the profile. */
export function requestGemini(request: GeminiRequest, options: GeminiClientOptions): Promise<GeminiReply> {
  return requestAssistant<GeminiReply>("gemini", request, options);
}

/** As `requestGemini`, but returns only a reply of the expected kind and throws the daemon's typed failure. */
export function callGemini<K extends GeminiReply["kind"]>(
  request: GeminiRequest,
  kind: K,
  options: GeminiClientOptions,
): Promise<Extract<GeminiReply, { kind: K }>> {
  return callAssistant<Extract<GeminiReply, { kind: K }>>("gemini", request, kind, options);
}

export const {
  submit: submitGeminiJob,
  read: readGeminiJob,
  list: listGeminiJobs,
  cancel: cancelGeminiJob,
  wait: waitForGeminiJob,
} = assistantJobCalls<PromptRequest, StoredPromptRequest, PromptReply>("gemini", geminiProtocolVersion);
