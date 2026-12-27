# Perplexity

`mini-edith perplexity` asks Perplexity a question on your own account and prints the answer with its sources.

This drives Perplexity's website. Perplexity's
[terms](https://www.perplexity.ai/hub/legal/terms-of-service) restrict automatic access to it, and Perplexity may
suspend or delete an account for it. You use it at your account's risk. The permitted way for a program is
Perplexity's paid [API](https://docs.perplexity.ai), which mini-edith does not use.

```sh
mini-edith perplexity auth
mini-edith perplexity serve
mini-edith perplexity prompt "what is the latest Node.js LTS release"
mini-edith perplexity prompt "and when does it reach end of life" --continue
mini-edith perplexity prompt "summarise this log" --file app.log --json
mini-edith perplexity prompt "compare two Go web frameworks" --session alpha --model claude-sonnet-5.5
mini-edith perplexity models
mini-edith perplexity usage
mini-edith perplexity list --limit 5
mini-edith perplexity read --session alpha
mini-edith perplexity sessions
mini-edith perplexity stop
```

`mini-edith perplexity serve` holds a browser on its own profile, `<data root>/perplexity-browser`, and the other
commands talk to it, as with [Gemini](gemini.md). It logs to `<data root>/perplexity.log`. The browser is headless: no
window opens. If Perplexity answers it with a bot check at the start, mini-edith opens a window out of view instead, once,
until `serve` stops; closing that window stops the daemon. `mini-edith perplexity status` shows `headless`.

Headless prompts, a follow-up, a file, and reads worked on December 27, 2026 without a bot check. A daemon that runs for
many hours and a real bot check have not been seen yet. With a [`browser`](configuration.md) setting, mini-edith starts
that browser headless too; use Chrome or Edge 132 or newer. One that cannot start headless makes `serve` fail with
the name of the setting.

## Sign in

`mini-edith perplexity auth` opens an ordinary, unautomated window of mini-edith's browser at Perplexity's sign-in page.
Sign in there with any method it offers. The window closes by itself once the session is saved; if it stays
open, quit it with Cmd+Q, and mini-edith then asks Perplexity whether you are signed in. Sign-in has ten minutes.
When the profile is already signed in, `auth` says so and opens no sign-in window; `--refresh` signs in again
regardless. Run it while `serve` is stopped.

If Perplexity shows a bot check later, or in the window too, mini-edith does not try again and says so. Pass it yourself with
`mini-edith perplexity stop && mini-edith perplexity auth --refresh`.

## Import a session

`mini-edith perplexity import-session --from <browser> --confirm` copies the Perplexity session of a browser on this
Mac instead, with the same `--profile` and `--dir` options as `mini-edith chatgpt import-session`. `mini-edith perplexity profiles`
lists the browser profiles that hold one. macOS asks once for access to that browser's Keychain item.

Only Perplexity's own session cookie is copied, even when you sign in to Perplexity with Google or Apple. Both
browsers then use the same session, so signing out in one may end it in the other. `auth` gives mini-edith a session
of its own; prefer it. An import that fails puts back the session mini-edith had before, or says that it could not.

## Prompt

The answer comes from Perplexity's saved conversation. `[1]` in it is source 1 of the `Sources:` list, and an
answer that names none prints `Sources: none`. A number without a source is listed as `[5] no source`, and a file
you attached as `[1] notes.txt (no web address)`. With `--search` an answer without any web page
fails instead, with `PERPLEXITY_NOT_GROUNDED` and the `read` command that shows it. `--json` returns `response`, `sources`, `model`,
`mode`, `conversation`, and the `job`. `mode` is `pro` or `basic`: Perplexity uses basic search once the Pro
Search allowance is used up.

Perplexity removes `[1]` from the text of an answer when it stands for no source, so ask for code in a code block:
in plain text `x[1]` can come back as `x`.

mini-edith sends a prompt only while the composer is in Search mode and holds exactly your text and the files you named,
and `--timeout` has not passed. If not, it empties the composer and says that nothing was sent. An error after
sending says that the prompt was, or may have been, sent; read the conversation before you rerun it, because mini-edith
never sends twice by itself. Perplexity's page also passes typed text to its suggestion service before anything is
sent.

`Perplexity's page may have changed: ...` means that a reply lacks something mini-edith needs, such as the list of
sources behind a `[3]` in the answer. mini-edith then shows no answer rather than a part of one; open the conversation in
Perplexity.

A prompt has at most 40,000 characters. Attach longer text with `--file <path>`, up to 10 files of at most 20 MB
each and 50 MB together. Perplexity has a weekly allowance for files, and saves
them under plain names: `café notes.txt` becomes `cafe-notes.txt`.

`--model <name>` takes a name `mini-edith perplexity models` lists; without it the account's own choice stays. A model
your plan lacks fails with `PERPLEXITY_MODEL_UNAVAILABLE` before anything is sent. `mini-edith perplexity usage` shows
your plan and what is left of its allowance; a used-up one fails with `PERPLEXITY_LIMIT_REACHED`.

`--model` has not been tried on the live site yet, only in tests. Check `label` in the `--json` answer when the
model matters.

`--continue`, `--continue=<id>`, `--session <name>`, and `--new` work as for [ChatGPT](chatgpt.md), and `--async`
runs a prompt as a [job](assistant-jobs.md). Only a conversation whose last turn was an ordinary search can be
continued, not one that ran in Computer or Deep Research. A conversation's id is the last part of its
`www.perplexity.ai/session/<id>` address; `/search/<id>` works too.

`list` names recent conversations and `read` prints one with its sources; a turn without an answer shows as still
answering or as failed. `list` reads at most 200 entries,
Computer tasks included, and says so when it stopped there. While a prompt runs, `list`, `read`, `models`,
`usage`, and `sessions` wait behind it and give up after 30 seconds; run them again once the prompt is done.

Deep Research, Computer, Model Council, and incognito conversations are not available through mini-edith.

Prompts and files go to Perplexity and stay in your account's history. Never include credentials, OTPs, personal
data, or production output that may contain secrets. See
[decision 027](../decisions/027_perplexity_prompting.md).
