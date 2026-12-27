# 027: Perplexity Prompting Through a Held Browser Session

Status: Accepted

## Decision

`mini-edith perplexity` prompts Perplexity in its web app, signed in with the user's own account, and returns the
answer with its numbered sources. It works as `mini-edith gemini` does (decision 019).

- **Terms.** This drives the website. Perplexity's terms restrict automatic access to it and let Perplexity
  suspend or delete an account at its own discretion. The paid Perplexity API is the permitted way for a
  program. mini-edith uses the website all the same, at the risk of the user's account, and the guide says so first. The terms in force on December 26, 2026 forbid to "use any robot, spider, crawlers, scraper, or other
  automatic device, process, software or queries that intercepts, 'mines,' scrapes, extracts, or otherwise
  accesses the Services to monitor, extract, copy or collect information or data"
  ([section 5.2](https://www.perplexity.ai/hub/legal/terms-of-service-prior-2026-01-23)); the terms from
  January 1, 2027 keep that rule ([section 5.2](https://www.perplexity.ai/hub/legal/terms-of-service)).
- **One ordinary user.** One prompt or read runs at a time, nothing is repeated by itself, and history is read
  only as far as a command asks. Nothing hides the automation. Only the user passes a bot check, in the plain
  window `auth` opens (decision 018).
- **Held browser, headless.** `mini-edith perplexity serve` owns `<data root>/perplexity-browser` and answers on
  `<data root>/perplexity.sock`. It runs the full Chromium headless (`channel: "chromium"`, not the smaller headless
  shell), with its user agent unchanged, so the site sees `HeadlessChrome`. ChatGPT and Gemini stay headed.
- **One fallback.** When the first page of a headless browser is a bot check, mini-edith closes it, waits until the
  profile is free, and opens a headed window out of view, once, which stays for that daemon's life. No other failure
  does this: offline, slow, or signed out stays headless. When the headed page is checked too, commands fail with
  the advice to run `auth`. A check that appears later is never retried or answered by a change of mode: before the
  click the error says that nothing was sent, after it that the prompt may have been sent. `status` says which mode
  runs.
- **Configured browser.** The `browser` setting (decision 010) names the binary here too. Playwright starts it with
  `--headless`. That is the new headless mode since Chrome 132; an older one runs its old mode, which was not
  tested. A browser that cannot start headless makes `serve` fail with the name of the setting, without a window.
- **Shared code.** The server, the client, prompt jobs, named sessions, and the daemon commands are Gemini's,
  moved to `src/services/assistant/` and `src/cli/assistant-commands.ts`. ChatGPT keeps its own.
- **Prompt entry.** The prompt is pasted in one step and read back from the editor's own state. mini-edith compares
  the whole text and the files the composer holds directly before its one click on Submit, checks that the page is
  still Perplexity's, and on any difference empties the composer and says that nothing was sent (decision 025).
  After the click every error says that the prompt was, or may have been, sent. A prompt
  over 40,000 characters is refused, because the page turns a longer paste into a file.
- **The answer is read back.** mini-edith waits for the page's own answer request to end, then reads the saved
  conversation. The page cancels that request itself once the answer is whole, so a cancelled one counts as ended.
  The new turn is the one whose id was not there before the send, so an old answer to the same question never
  passes for it, and its prompt, files, mode, and requested model must match. Perplexity saves a file under a
  plain-Latin name (`café notes.txt` as `cafe-notes.txt`), so names are compared by their letters and digits,
  and a name in another script or with symbols by its extension only. The answer and its sources come from that record, not from
  the stream or the screen.
- **Strict records.** A field mini-edith needs that is missing or of another shape is an error that names it, never an
  empty or shorter result. This includes an answer still being written, one split in a way mini-edith does not know, a
  cited `[n]` when the record has no list of sources, and a conversation that does not say whether it goes on.
- **Search only.** mini-edith reads the mode from the composer's own mode buttons, before it pastes and again right
  before the click, and sends nothing unless exactly Search is on. A conversation is continued only after its last
  turn was read as an ordinary, finished search. Computer and Deep Research turns can spend credits, and a
  follow-up would run in the same mode.
- **Sources.** `[n]` in an answer is source `n`. A number the list does not reach, such as a plain `[5]` in the
  text, is kept and listed as having no source. An uploaded file is listed without its address. An answer without
  any prints `Sources: none`, and `--search` fails it with `PERPLEXITY_NOT_GROUNDED`.
- **Fixed reads.** Models, allowance, the account and its plan, the conversation list, and one conversation are the only requests
  mini-edith makes itself. They run inside the page, on Perplexity's origin, and follow no redirect. The session never
  leaves the browser, and of a record only named fields are read, because it also holds a write token.
- **Sign-in.** `auth` opens an ordinary window. `import-session` copies the session from a browser on this Mac, as
  decision 017 does, but takes only `__Secure-next-auth.session-token` of `perplexity.ai`. Every other cookie of
  the source browser stays encrypted and unread, Google's and the source's Cloudflare clearance included. When the
  write fails, the profile's earlier cookies are put back; this holds for the ChatGPT and Gemini imports
  too, which share the code.
- **No secrets in errors.** A Playwright message can quote a request, so none is passed on; each failure has a
  fixed text.

## Rationale

mini-edith uses the accounts its user already has, for Perplexity as for ChatGPT and Gemini. Perplexity's request
carries dozens of fields and experiment flags, so the page sends it, not mini-edith.

Two official ways exist and were not chosen. The API needs its own key and is billed apart from a subscription.
The `perplexity` command-line tool runs Perplexity Computer, an agent paid in credits, and not a search.

## Consequences

Perplexity can change its page, its records, or its bot check at any time. A changed page fails a prompt before it
is sent, and a changed record fails the check after it, instead of returning a wrong answer.

Checked on the live site on December 27, 2026, headless, on a signed-in Pro account with an imported session: an
answer with sources and `--search`, a follow-up in its thread, an attached file with an accent and a space in its
name, a prompt job without sources, and `status`, `models`, `usage`, `list`, `read`, `jobs`, and `sessions`. No page
load, read, or prompt met a bot check.

Not proved: a daemon that runs for many hours, `auth`'s sign-in window, and a real bot check, for which the fallback
is tested with fakes only.

Perplexity removes a `[1]` that stands for no source from the text of an answer, so code written as plain text can lose
its indexes: `x[1] + x[2]` came back as `x + x`. In a code block it stayed. The record itself lacks them.

A list or read queued behind a running prompt gives up after 30 seconds, as it does for Gemini.

Text in the composer reaches Perplexity's suggestion service before Submit, so a refused prompt may still have been
seen by Perplexity.

Deep Research, Computer, Model Council, and incognito conversations are left out: the first three can spend
credits, and whether an incognito conversation can be read back has not been tried.

`--model` is built and tested against fakes only; it has not been tried on the live site.
