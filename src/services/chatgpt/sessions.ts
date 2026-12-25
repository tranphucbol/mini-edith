import type { Logger } from "@/core/debug.ts";
import { NamedSessionStore } from "@/services/assistant/session-store.ts";

export { sessionsFileMode, sessionsFileVersion } from "@/services/assistant/session-store.ts";

export interface ChatGptSessionStoreOptions {
  path: string;
  logger?: Logger;
}

/** The ChatGPT daemon's named-session bindings; see docs/decisions/014_chatgpt_conversation_reads_and_named_sessions.md. */
export class ChatGptSessionStore extends NamedSessionStore {
  constructor(options: ChatGptSessionStoreOptions) {
    super({ ...options, area: "chatgpt" });
  }
}
