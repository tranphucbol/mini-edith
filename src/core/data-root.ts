import { homedir } from "node:os";
import { resolve } from "node:path";

/**
 * Locates every mini-edith-owned runtime artifact under one XDG data root, as accepted in decision 003.
 *
 * The Chromium profiles hold interactive sign-in cookies that cost a manual login to rebuild, so they are
 * state rather than cache and belong under `$XDG_DATA_HOME`. The root is mini-edith's own, so
 * no other tool opens the same profile.
 */

/**
 * Directory name of the Chromium persistent profile held open by `mini-edith chatgpt serve`.
 *
 * Each daemon has a profile of its own, so decision 007's `${profile}.lock` yields two disjoint locks and
 * one held session cannot block the other. See docs/decisions/011_chatgpt_prompting.md.
 */
export const chatgptBrowserDirectoryName = "chatgpt-browser";
/** File name of the ChatGPT daemon's Unix domain socket within the data root. */
export const chatgptSocketName = "chatgpt.sock";
/**
 * File name of the ChatGPT daemon's own log within the data root.
 *
 * Here rather than beside the launcher so the browser layer can name it in an error: a failed turn's
 * detail is logged by the daemon, never by the client's `--debug`.
 */
export const chatgptLogName = "chatgpt.log";
/**
 * File name of the named-session bindings within the data root.
 *
 * A sibling of the socket rather than a file inside the profile: the profile is Chromium's to rewrite,
 * and a binding must survive a profile mini-edith may one day have to recreate.
 */
export const chatgptSessionsName = "chatgpt-sessions.json";
/**
 * Directory name of the Chromium persistent profile held open by `mini-edith gemini serve`.
 *
 * See docs/decisions/019_gemini_prompting.md.
 */
export const geminiBrowserDirectoryName = "gemini-browser";
/** File name of the Gemini daemon's Unix domain socket within the data root. */
export const geminiSocketName = "gemini.sock";
/** File name of the Gemini named-session bindings within the data root. */
export const geminiSessionsName = "gemini-sessions.json";
/**
 * Directory name of the ChatGPT daemon's prompt job records within the data root.
 * See docs/decisions/021_assistant_prompt_jobs.md.
 */
export const chatgptJobsDirectoryName = "chatgpt-jobs";
/** Directory name of the Gemini daemon's prompt job records within the data root. */
export const geminiJobsDirectoryName = "gemini-jobs";
/**
 * Directory name of the Chromium persistent profile held open by `mini-edith perplexity serve`.
 * A sibling of the other two profiles with its own `${profile}.lock`; see docs/decisions/027_perplexity_prompting.md.
 */
export const perplexityBrowserDirectoryName = "perplexity-browser";
/** File name of the Perplexity daemon's Unix domain socket within the data root. */
export const perplexitySocketName = "perplexity.sock";
/** File name of the Perplexity named-session bindings within the data root. */
export const perplexitySessionsName = "perplexity-sessions.json";
/** Directory name of the Perplexity daemon's prompt job records within the data root. */
export const perplexityJobsDirectoryName = "perplexity-jobs";
/** Applied to the data root and the browser profiles. */
export const dataDirectoryMode = 0o700;

/**
 * Resolves the data root, highest precedence first: `MINI_EDITH_DATA_HOME` used as the root itself,
 * `XDG_DATA_HOME` joined with `mini-edith`, then `~/.local/share/mini-edith`. A blank value is ignored.
 */
export function resolveDataRoot(env: NodeJS.ProcessEnv = process.env, homeDirectory: string = homedir()): string {
  const explicit = env.MINI_EDITH_DATA_HOME?.trim();
  if (explicit) return resolve(explicit);
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg) return resolve(xdg, "mini-edith");
  return resolve(homeDirectory, ".local/share", "mini-edith");
}
