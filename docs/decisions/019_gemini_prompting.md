# 019: Gemini Prompting Through A Held Browser Session

Status: Accepted

## Decision

The `gemini` area prompts `gemini.google.com` the way decision 011 prompts ChatGPT: a headed
Chromium held open by a local daemon that drives the signed-in web UI, with a thin client talking to it
over a Unix socket.

```sh
mini-edith gemini auth [--refresh]
mini-edith gemini serve [--foreground]
mini-edith gemini prompt "<text>" [--model <name>] [--file <path>]... [--search]
                    [--continue[=<id>]] [--session <name>] [--new] [--timeout <s>]
mini-edith gemini models | list [--limit 20] | read <id> | read --session <name> | sessions
mini-edith gemini status | stop
mini-edith gemini profiles | import-session --from <browser> [--profile <name>] [--dir <path>] --confirm
```

Everything decision 011 settled for ChatGPT holds here unless this record says otherwise: a disjoint profile
`<dataRoot>/gemini-browser` with its own `${profile}.lock`; a socket `<dataRoot>/gemini.sock` with mode `0600`
speaking newline-delimited JSON under its own protocol version, with `status` and `stop` exempt from the
version check (decision 016); `serve` detaching by default with its log at `<dataRoot>/gemini.log`; one
serialized turn at a time; named sessions in `<dataRoot>/gemini-sessions.json` (decision 014); and follow-ups
that open the conversation and assert the URL before sending (decision 012). The area is opt-in and accepts
the same terms-of-service and account risk.

**Sign-in is a plain window, not an import.** `mini-edith gemini auth` opens the bundled browser on the Gemini
profile without automation (the decision 018 technique), at Google's sign-in page continuing to
`/app`; it polls the profile's cookie store for `__Secure-1PSID` on `google.com`, terminates the browser
once it appears so the cookies are flushed, and confirms the session with one automated launch. It skips
the window when the stored session already works, unless `--refresh`. Google accepts this sign-in because
the window is not automated. `import-session` is kept, with decision 017's guards, for users who prefer it,
but it warns that the imported cookies are the whole Google account and that Google revokes a session
two browsers keep using.

**Turns are sent by the UI and verified by reading them back.** mini-edith picks the model in the mode
picker, attaches files through the file chooser, enters the prompt into the composer, and presses Enter once
the composer holds all of it (decision 026). It waits
for a new `model-response` whose footer is complete, then reads the conversation through the page's own
`batchexecute` endpoint (rpc `hNvQHb`) and checks the newest turn against what was asked: the prompt as
typed, the conversation continued, every file attached by name, the mode id of the option clicked, and a
successful candidate. Any mismatch fails the command with a message naming it. The answer, its Search
sources, and the model name returned to the caller come from that record, not from the DOM.

**Models are named by the picker.** `mini-edith gemini models` lists each mode the account's picker offers by
a name derived from its label without the version: `3.5 Flash-Lite` is `flash-lite`, `4 Hydrogen` is
`hydrogen`. `--model <name>` selects that entry on every turn; without `--model` the turn keeps the mode
the account has selected, which `models` marks. The label is read from the option's `.sublabel`, below a
localized description. A name the account does not offer, or an upsell entry, fails with
`GEMINI_MODEL_UNAVAILABLE` and lists the names it does offer; mini-edith never falls back to another model.
The read-back accepts the turn when its recorded mode id equals the clicked entry's, or, for an entry
such as `argon` whose id the record does not repeat, when the recorded label has the same name. The reply's
`model` is that name, with the recorded `label` and `modelName`. Thinking levels and tools are out of scope.

**The window sits out of view rather than minimized.** It is asked for far beyond the bottom-right corner,
which macOS clamps to a sliver about 40 px square. A minimized window produces no frames, and Gemini
renders its mode picker and an opened conversation's turns only on frames.

**`--search` requires grounding instead of forcing it.** Gemini has no control that forces Google Search,
so `--search` asks mini-edith to refuse an answer that cites no Search sources, with `GEMINI_NOT_GROUNDED`.
The turn still happened and stays bound to the session, and the error names the `read` command that shows it.
Sources are always printed when present, as a numbered `Sources:` block.

**Files travel in the request.** The CLI reads up to 10 files of at most 20 MB each (50 MB together)
relative to the caller's directory and sends their bytes base64-encoded in the request, so the daemon
never reads a path.

`list` pages through `MaZiqc` with its page token and `read` renders `hNvQHb` as a transcript.

## Rationale

**Importing a session from an everyday browser does not survive.** In a trial, Google cookies
imported from an everyday browser worked for one turn, and within minutes Google revoked the session in both
browsers. Google rotates `__Secure-1PSIDTS` and treats two clients rotating the same
session as theft. Signing the profile in on its own avoids sharing a session at all, and a plain,
unautomated window is the one place Google lets that profile sign in; automated launches of the same
profile stay signed in afterwards.

**The send path is not readable, but the record is.** The web app sends a turn over a WebChannel to
`geminiweb-pa.clients6.google.com/v1/processSession` with base64 protobuf bodies and a BotGuard token, and
streams the answer on a backchannel that is aborted at the end. Parsing that is reimplementing an
undocumented, anti-automation transport. The conversation record behind `hNvQHb` carries everything the
command needs — prompt, attachments, mode id, model name, Markdown, sources, ids — in stable JSON arrays, and
the page's own `at` token and session parameters let mini-edith call it in-page. Reading back is also stronger
verification than asserting an outgoing body, because it checks what Google stored.

**Fixed aliases would not last.** In November 2026 Google renamed `3.8 Flash` to `4 Hydrogen` under the same
mode id and added `4 Argon` and an upsell `4 Carbon`, so a built-in `flash` alias would have matched nothing.
Names taken from the picker follow such a change; a caller learns a new name from `mini-edith gemini models`.

**Minimized was measured too slow.** With the window minimized, the mode picker appeared 24 to 34 s after
the composer and a reopened conversation's turns 20 s or more later; out of view, both took about 2 s.
Moving the window by CDP is clamped back on screen by macOS (decision 011 records the same for ChatGPT),
so a corner sliver stays visible; the bottom-right corner keeps it smallest.

**Selectors are not localized text.** The web UI is translated for each account; the composer, mode
picker, options, and uploader are found by `data-test-id` and element names, and the option id is the
suffix of its `data-test-id`.

## Consequences

The area depends on undocumented JSON array positions in `hNvQHb` and `MaZiqc`; those are parsed by pure
functions in `src/services/gemini/` tested against recorded, sanitized fixtures, so a layout change fails
there first. Model names change when Gemini renames a mode; a script that names a model breaks with
`GEMINI_MODEL_UNAVAILABLE`, which lists the current names, rather than running on another model. A
dialog Gemini lays over the app, such as an invitation to connect Google apps, is closed with Escape
before the composer is used, since its backdrop swallows clicks.

A sliver of the held window stays visible in the bottom-right corner of the screen while `serve` runs.

The Flash model was observed answering slowly and sometimes failing server-side; such a turn fails with
`Gemini failed to answer: <text>` rather than returning the failure text as an answer.

How long a signed-in profile stays valid without use is not yet measured. When it lapses, prompts fail
with `GEMINI_SIGNED_OUT` and `mini-edith gemini auth` signs in again.

ChatGPT, Gemini, and Perplexity share the session store in `src/services/assistant/session-store.ts`, the background
launcher, which takes the area it starts, and the plain-window helper, which takes a sign-in target.
