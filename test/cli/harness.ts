import type { Config } from "@/core/config.ts";
import type { ApplicationDependencies } from "@/cli/application.ts";

export const testConfig: Config = {
  dataRoot: "/tmp/mini-edith-test-data",
  chatgptProfile: "/tmp/mini-edith-test-chatgpt-browser",
  chatgptSocket: "/tmp/mini-edith-test-data/chatgpt.sock",
  chatgptSessions: "/tmp/mini-edith-test-data/chatgpt-sessions.json",
  chatgptJobs: "/tmp/mini-edith-test-data/chatgpt-jobs",
  geminiProfile: "/tmp/mini-edith-test-data/gemini-browser",
  geminiSocket: "/tmp/mini-edith-test-data/gemini.sock",
  geminiSessions: "/tmp/mini-edith-test-data/gemini-sessions.json",
  geminiJobs: "/tmp/mini-edith-test-data/gemini-jobs",
  browser: {},
};

export function dependencies(overrides: ApplicationDependencies = {}): ApplicationDependencies {
  return {
    version: "1.2.3-test",
    // No test may reach a real home directory, for its data or its settings.
    loadConfig: () => testConfig,
    loadSettings: () => ({ debug: "none" }),
    ...overrides,
  };
}
