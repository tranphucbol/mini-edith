import {
  assistantJobCalls,
  callAssistant,
  type AssistantClientOptions,
  type AssistantWaitOptions,
} from "@/services/assistant/client.ts";
import type { PromptRequest, StoredPromptRequest } from "@/services/assistant/requests.ts";
import {
  perplexityProtocolVersion,
  type PerplexityReply,
  type PerplexityRequest,
  type PromptReply,
} from "./protocol.ts";

export type PerplexityWaitOptions = AssistantWaitOptions<StoredPromptRequest, PromptReply>;

/** Where a backgrounded Perplexity daemon's own output goes, under the data root. */
export const perplexityLogName = "perplexity.log";

/** Sends one request to the Perplexity daemon and returns the reply of that kind, or throws its typed failure. */
export function callPerplexity<K extends PerplexityReply["kind"]>(
  request: PerplexityRequest,
  kind: K,
  options: AssistantClientOptions,
): Promise<Extract<PerplexityReply, { kind: K }>> {
  return callAssistant<Extract<PerplexityReply, { kind: K }>>("perplexity", request, kind, options);
}

export const perplexityJobs = assistantJobCalls<PromptRequest, StoredPromptRequest, PromptReply>(
  "perplexity",
  perplexityProtocolVersion,
);
