# Gemini

Use this guide only when the user explicitly asks to query Gemini through mini-edith, to send a local file to
Gemini with a prompt, to require a Search-grounded Gemini answer, or to read back a Gemini conversation. To
transcribe a recording, follow [Audio transcripts](audio-transcript.md), which drives these commands for you.

## Commands

```sh
mini-edith gemini auth [--refresh]
mini-edith gemini serve
mini-edith gemini status
mini-edith gemini models
mini-edith gemini prompt "<text>" [--model <name>] [--file <path>]... [--search] [--session <name>] [--new] [--continue[=<id>]] [--timeout 300] [--async] [--json]
mini-edith gemini job <job-id> [--wait] [--timeout 300] [--json]
mini-edith gemini jobs [--limit 20]
mini-edith gemini cancel <job-id>
mini-edith gemini sessions
mini-edith gemini list [--limit 20]
mini-edith gemini read <conversation-id> | mini-edith gemini read --session <name>
mini-edith gemini stop [--force]
mini-edith gemini profiles
mini-edith gemini import-session --from <chrome|brave|edge|chromium> [--profile <name>] [--dir <path>] --confirm
```

The daemon owns a separate persistent profile at `<data root>/gemini-browser` and keeps a real headed
browser window out of view in a screen corner. `serve` starts it in the background and returns once its
socket answers; its output is in `<data root>/gemini.log`. If `status` reports `signedIn=false`, ask the user
to run `mini-edith gemini auth`, which opens an ordinary browser window for them to sign in to Google and closes
it once the session exists. `challenged=true` means Google is asking the profile to prove it is not a robot
after many launches; wait and retry rather than relaunching repeatedly.

Prefer `auth` over `import-session`. Imported cookies are the whole Google account, and Google revokes a
session that two browsers keep using, signing out both; use `import-session` only when the user asks and the
source browser will stop using that session.

## Prompting

`--model` takes a name `mini-edith gemini models` lists (such as `flash-lite`, `pro`, or whatever the account's
picker currently offers); without it the turn uses the model already selected in the account. Gemini
renames models, so read `models` rather than guessing a name. The reply's `model`, `label`, and `modelName`
report what Gemini actually used, and a turn that did not use the requested model fails.

Pass code, YAML, Markdown source, or a diff that must stay exact with `--file`, not inside the prompt. Gemini's
editor would reformat some list-like lines, such as indented `- ` lines in YAML, `* ` bullets, or bullets nested
by four spaces. In a prompt with such a line, every line that looks like a list item (`- `, `* `, `1. `) is sent
with an invisible zero-width space (U+200B) at its start, the editor's mark for plain text, also inside code
fences and YAML. mini-edith does not warn about it. `--file` attaches the file's bytes unchanged.

Long text can go in the prompt itself. mini-edith sends nothing if Gemini's composer did not take the prompt whole,
for example because it is over the selected model's limit, or if `--timeout` has passed; the error then says
`Nothing was sent`. An error that says `The prompt may have been sent` is different: read the conversation it
names, or the newest one of `mini-edith gemini list`, before sending the prompt again.

`--file <path>` attaches a local file and may repeat: at most 10 files, 20 MB each, 50 MB in total, with
distinct file names. mini-edith checks that every file was attached to the recorded turn. Audio, images, PDFs,
and text all work.

`--search` requires the answer to be grounded in Google Search; Gemini decides itself whether to search, so
an ungrounded answer fails with `GEMINI_NOT_GROUNDED` and names the conversation to read it from. Sources
print as `[n]` markers with a `Sources:` block, and `--json` returns them as `sources`.

`--session`, `--new`, and `--continue` work as they do for ChatGPT: a prompt with neither starts a fresh
conversation, `--continue` follows up the default session's conversation, `--continue=<id>` a specific one,
and `--session <name>` keeps a named thread (names match `^[a-z0-9][a-z0-9._-]{0,63}$`). Use them only when
the user asks to follow up. A second prompt waits behind the first.

## Prompt jobs

Every prompt runs as a job in the daemon. `prompt` without `--async` submits it and waits; its
`--json` record also names the `job`. With `--async`, `prompt` returns at once with the job id, its state,
and its place in the queue. Use it for a turn that can outlast the caller, such as a long recording.
`mini-edith gemini job <id>` reports a job's state, or prints the same answer the blocking prompt would once it
is done; `--wait [--timeout <s>]` polls until then. A wait that runs out exits with code 3 and leaves the
job running, so read it again later rather than sending the prompt again. A failed job exits 1 with the
error; a `GEMINI_NOT_GROUNDED` job still names the conversation holding its answer.

`jobs` lists the recent jobs, newest first, and `cancel <id>` removes a job that has not started; a running
turn cannot be cancelled. Jobs survive a daemon restart as records, but a job queued or running when the
daemon stopped becomes `lost`. If the error of a `lost` job, or of a wait that the daemon's stop cut short,
says that the prompt may have been sent, look at the newest conversation of `mini-edith gemini list` before
sending it again. `stop` refuses while a turn runs; `stop --force` stops anyway and cancels queued jobs.

## Reading conversations

`mini-edith gemini list` names recent conversations, newest first, and `mini-edith gemini read <id>` or
`read --session <name>` prints one as a transcript with each turn's attached file names, model, and sources.
Reads work on conversations the user started by hand and do not wait behind a running prompt.

## Safety

- Send only text and files the user intends to disclose to Google. Never include credentials, OTPs, access
  tokens, unrequested personal data, or raw production logs containing secrets.
- A transcript and a conversation list are the account holder's own content. Report only what the user
  asked for.
- Do not open the Gemini profile through another browser process, copy its cookies, or add
  headless-evasion flags. Leave a healthy daemon running; stop it only when the user asks.
