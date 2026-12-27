import { homedir } from "node:os";
import { join } from "node:path";
import {
  chatgptBrowserDirectoryName,
  chatgptJobsDirectoryName,
  chatgptSessionsName,
  chatgptSocketName,
  geminiBrowserDirectoryName,
  geminiJobsDirectoryName,
  geminiSessionsName,
  geminiSocketName,
  perplexityBrowserDirectoryName,
  perplexityJobsDirectoryName,
  perplexitySessionsName,
  perplexitySocketName,
  resolveDataRoot,
} from "./data-root.ts";
import type { Settings } from "./settings.ts";

/**
 * The launch options that select the browser binary, spread verbatim into `launchPersistentContext`.
 * Empty is the default and the only shape an installation without a settings file ever sees, so the
 * bundled Chromium decision 008 measured stays the default. See
 * docs/decisions/010_configured_browser_binary.md.
 */
export interface BrowserLaunch {
  executablePath?: string;
  channel?: string;
}

export interface Config {
  /** Root of every mini-edith-owned runtime artifact. See docs/decisions/003_xdg_data_layout.md. */
  dataRoot: string;
  /**
   * The ChatGPT daemon's Chromium persistent profile, `<dataRoot>/chatgpt-browser`, held open by
   * `mini-edith chatgpt serve`. See docs/decisions/011_chatgpt_prompting.md.
   */
  chatgptProfile: string;
  /**
   * The ChatGPT daemon's Unix domain socket, `<dataRoot>/chatgpt.sock`, created `0600`. Resolved here
   * rather than in the daemon so the server and the client cannot disagree about its location.
   */
  chatgptSocket: string;
  /**
   * The named-session bindings, `<dataRoot>/chatgpt-sessions.json`, created `0600`. Resolved here for
   * the same reason as the socket: only the daemon touches the file, but the path must not be a second
   * opinion held inside it. See docs/decisions/014_chatgpt_conversation_reads_and_named_sessions.md.
   */
  chatgptSessions: string;
  /**
   * The ChatGPT daemon's prompt job records, `<dataRoot>/chatgpt-jobs`, created `0700` with `0600`
   * files. See docs/decisions/021_assistant_prompt_jobs.md.
   */
  chatgptJobs: string;
  /**
   * The Gemini daemon's Chromium persistent profile, `<dataRoot>/gemini-browser`, held open by
   * `mini-edith gemini serve`. See docs/decisions/019_gemini_prompting.md.
   */
  geminiProfile: string;
  /** The Gemini daemon's Unix domain socket, `<dataRoot>/gemini.sock`, created `0600`. */
  geminiSocket: string;
  /** The Gemini named-session bindings, `<dataRoot>/gemini-sessions.json`, created `0600`. */
  geminiSessions: string;
  /** The Gemini daemon's prompt job records, `<dataRoot>/gemini-jobs`, created `0700`. */
  geminiJobs: string;
  /**
   * The Perplexity daemon's Chromium persistent profile, `<dataRoot>/perplexity-browser`, held open by
   * `mini-edith perplexity serve`. See docs/decisions/027_perplexity_prompting.md.
   */
  perplexityProfile: string;
  /** The Perplexity daemon's Unix domain socket, `<dataRoot>/perplexity.sock`, created `0600`. */
  perplexitySocket: string;
  /** The Perplexity named-session bindings, `<dataRoot>/perplexity-sessions.json`, created `0600`. */
  perplexitySessions: string;
  /** The Perplexity daemon's prompt job records, `<dataRoot>/perplexity-jobs`, created `0700`. */
  perplexityJobs: string;
  /** The browser binary from settings, empty unless the file names one. There is no environment override. */
  browser: BrowserLaunch;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = homedir(),
  settings?: Settings,
): Config {
  const dataRoot = resolveDataRoot(env, homeDirectory);
  return {
    dataRoot,
    chatgptProfile: join(dataRoot, chatgptBrowserDirectoryName),
    chatgptSocket: join(dataRoot, chatgptSocketName),
    chatgptSessions: join(dataRoot, chatgptSessionsName),
    chatgptJobs: join(dataRoot, chatgptJobsDirectoryName),
    geminiProfile: join(dataRoot, geminiBrowserDirectoryName),
    geminiSocket: join(dataRoot, geminiSocketName),
    geminiSessions: join(dataRoot, geminiSessionsName),
    geminiJobs: join(dataRoot, geminiJobsDirectoryName),
    perplexityProfile: join(dataRoot, perplexityBrowserDirectoryName),
    perplexitySocket: join(dataRoot, perplexitySocketName),
    perplexitySessions: join(dataRoot, perplexitySessionsName),
    perplexityJobs: join(dataRoot, perplexityJobsDirectoryName),
    browser: { ...settings?.browser },
  };
}
