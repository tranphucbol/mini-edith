import type { Logger } from "@/core/debug.ts";
import { NamedSessionStore } from "@/services/assistant/session-store.ts";

export interface GeminiSessionStoreOptions {
  path: string;
  logger?: Logger;
}

/** The Gemini daemon's named-session bindings, `<dataRoot>/gemini-sessions.json`; see decision 019. */
export class GeminiSessionStore extends NamedSessionStore {
  constructor(options: GeminiSessionStoreOptions) {
    super({ ...options, area: "gemini" });
  }
}
