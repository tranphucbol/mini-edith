# Gemini

```sh
mini-edith gemini auth
mini-edith gemini serve
mini-edith gemini status
mini-edith gemini models
mini-edith gemini prompt "explain a monad in one sentence"
mini-edith gemini prompt "summarise this log" --file app.log --model pro
mini-edith gemini prompt "compare these two specs" --file a.pdf --file b.pdf
mini-edith gemini prompt "what is the latest Node.js LTS release" --search --json
mini-edith gemini prompt "and when does it reach end of life" --continue
mini-edith gemini prompt "list three Go web frameworks" --session alpha --model flash-lite
mini-edith gemini prompt "which of those is fastest" --session alpha
mini-edith gemini prompt "start over on this topic" --session alpha --new
mini-edith gemini sessions
mini-edith gemini list --limit 5
mini-edith gemini read <conversation id>
mini-edith gemini read --session alpha
mini-edith gemini stop
```

Gemini works like the ChatGPT area: `mini-edith gemini serve` holds a headed browser on its own
profile, `<data root>/gemini-browser`, and every other command talks to it over `<data root>/gemini.sock`.
`serve` detaches and logs to `<data root>/gemini.log`; `--foreground` keeps it attached for `--debug`.
The window is moved out of view; macOS leaves a small corner of it visible at the bottom right of the
screen. Closing the window stops it, the same as `mini-edith gemini stop`.

`mini-edith gemini auth` signs that profile in to Google. It opens an ordinary, unautomated window of mini-edith's
browser at Google's sign-in page; sign in there and mini-edith closes the window by itself once the session
cookie appears. Google refuses sign-in in an automated browser, which is why the window is ordinary. When
the profile is already signed in, `auth` says so and opens nothing; `--refresh` signs in again regardless.
Closing the window early, or leaving sign-in unfinished for five minutes, fails the command. Run it while
`serve` is stopped. A prompt to a signed-out profile fails with `GEMINI_SIGNED_OUT` and this command.

`mini-edith gemini import-session --from <browser> --confirm` copies a Google session from your everyday browser
instead. `mini-edith gemini profiles` lists the browser profiles it can read, and `--profile` and `--dir` work as they
do for `mini-edith chatgpt import-session`. It copies every `google.com` cookie, which is your whole Google account,
and Google revokes a session that two browsers keep using, signing both out. Prefer `auth`; if you import, sign in
from a private or guest window, import from it, and close it. An import that fails to write its cookies puts the
earlier sign-in back.

mini-edith sends a prompt only while Gemini's composer holds all of it and `--timeout` has not passed. If not, it
clears the composer and fails, saying that nothing was sent; a prompt over the selected model's limit fails
the same way. An error after sending says that the prompt may have been sent, so look at the
conversation before rerunning it ([decision 026](../decisions/026_gemini_prompt_entry.md)).

Gemini's editor reformats some list-like lines: indented `- ` lines in YAML or code, `* ` bullets, and bullets
nested by four spaces. In a prompt with such a line, every line that looks like a list item is sent with an
invisible zero-width space at its start, the editor's own mark for plain text. To keep code or YAML exact,
attach it with `--file`.

mini-edith then reads the turn back from the conversation and checks it: the prompt as sent, the conversation
it continued, each attached file, and the model. A turn that fails any check, or that Gemini itself failed to answer, fails the command with the reason.

`mini-edith gemini models` lists the models Gemini's picker offers the signed-in account, named by their label
without the version: `3.5 Flash-Lite` is `flash-lite`, `4 Hydrogen` is `hydrogen`. `--model <name>` picks
one; without it a prompt uses the model the account has selected, which `models` marks. Google renames
models from time to time, so check `models` when a name stops working. A name the account does not offer
fails with `GEMINI_MODEL_UNAVAILABLE` and lists the ones it does; mini-edith never substitutes another. The
reply names the model the turn used, with Gemini's own name for it, such as `gemini-3.5-flash-lite`.

`--file <path>` attaches a file and can be repeated, up to 10 files of at most 20 MB each and 50 MB
together. Paths are relative to your terminal's directory, and two files with the same name are refused.

Gemini has no switch that forces Google Search, so `--search` makes Search a requirement instead: an
answer that cites no Search source fails with `GEMINI_NOT_GROUNDED` and the `read` command that shows it.
Sources are printed whenever Gemini cites them, as a numbered `Sources:` block.

`--continue`, `--continue=<id>`, `--session <name>`, and `--new` follow the ChatGPT rules: a session
remembers its latest conversation in `<data root>/gemini-sessions.json`, a bare `--continue` follows the
`default` session, and a conversation that can no longer be opened fails as rebindable. A conversation id is
the `c_…` value from `--json`, or the hexadecimal part of a `gemini.google.com/app/<id>` address.

`mini-edith gemini list` names the most recent conversations, with `--limit` (default 20, maximum 100).
`mini-edith gemini read <id>` prints one as a transcript with each turn's files, model, and sources, and
`read --session <name>` reads a session's conversation.

The bundled `mini-edith` skill also transcribes recordings. Ask your agent to transcribe or summarize an audio or
video file, and it runs `skills/mini-edith/scripts/audio_pipeline.py`, which needs python3 and ffmpeg. The script
shrinks the audio and cuts a recording longer than 30 minutes into parts of about 20 minutes at quiet
moments, so each part fits Gemini's 20 MB limit. Gemini transcribes the parts in one conversation, and
ChatGPT summarizes the joined transcript. `transcript.md` and `summary.md` land in
`<audio name>.transcript/` next to the recording. The recording is sent to Google and its transcript to
OpenAI.

Prompt text and attached files are sent to Google and stored in the signed-in Google account. The same care
applies as for ChatGPT: never include credentials, OTPs, personal data, or production output that may contain
secrets. See [decision 019](../decisions/019_gemini_prompting.md).
