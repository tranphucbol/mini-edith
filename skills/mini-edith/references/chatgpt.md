# ChatGPT

Use this guide only when the user explicitly asks to query ChatGPT through mini-edith, wants ChatGPT's
web-search answer and citations, asks ChatGPT to generate an image, or asks to read back a ChatGPT
conversation. A generic request to search the web does not require this account-backed browser workflow.

## Commands

```sh
mini-edith chatgpt serve
mini-edith chatgpt status
mini-edith chatgpt prompt "<text>" [--file <path>]... [--session <name>] [--new] [--no-search] [--archive] [--continue[=<id>]] [--timeout 300] [--images <dir> [--force]] [--async] [--json]
mini-edith chatgpt image "<prompt>" --out <file> [--session <name>] [--continue[=<id>]] [--archive] [--force] [--timeout 300] [--json]
mini-edith chatgpt image "<prompt>" --async [--session <name>] [--continue[=<id>]] [--archive] [--timeout 300] [--json]
mini-edith chatgpt job <job-id> [--wait] [--timeout 300] [--out <file> | --images <dir>] [--force] [--json]
mini-edith chatgpt jobs [--limit 20]
mini-edith chatgpt cancel <job-id>
mini-edith chatgpt sessions
mini-edith chatgpt list [--limit 20] [--offset 0]
mini-edith chatgpt read <conversation-id|url> [--images <dir> [--force]] | mini-edith chatgpt read --session <name> [--images <dir> [--force]]
mini-edith chatgpt stop [--force]
```

`serve` starts a detached daemon by default and returns after its Unix socket answers. Run it before the
first prompt; running it again is safe and reports that the daemon already exists. Use `--foreground` only
when diagnosing the daemon with `--debug`. Its background output is in `<data root>/chatgpt.log`.

The daemon owns a separate persistent profile at `<data root>/chatgpt-browser`. It launches a real headed
browser because ChatGPT rejects ordinary headless Chromium, minimizes the window while serving, and restores
it only when a human must sign in. Do not open this profile through another browser process or copy its
cookies. If `status` reports `signedIn=false`, complete sign-in in the window mini-edith restores.

## Prompting

Web search is on by default. mini-edith selects ChatGPT's Web search control, verifies that the outgoing turn
actually carries the search hint, waits for the complete event stream, replaces each cited claim marker with
`[n]`, and prints a `Sources:` block. `--json` returns the answer, structured citations, images,
conversation ID, search, archive, and continuation state, and elapsed time.

A searched answer can show web images. Each is inline in the answer as `![title](url)` and listed in an
`Images:` block with its size, URL, and source page. `--images <dir>` saves them as `image-<n>.<ext>`
(`read` names them `turn-<t>-image-<n>.<ext>`); with `--async`, save them later with `job <id> --images
<dir>`. Pick a fresh directory yourself unless the user named one; an existing file is refused unless
`--force`, and a failed image exits 1 with its reason while the rest still save.

An answer can also hold drawings, such as mockups and diagrams. `[drawing, image <n>: <title>]` marks each at
its place, and `--images <dir>` saves it as `image-<n>.svg`; under `--json` its `url` is the whole SVG as a
`data:` URL, so prefer `--images` over reading that. `[not shown here: …]` names what mini-edith could not rebuild
after the paragraph above it, such as sliders, charts, or icons: tell the user it exists on the ChatGPT page
instead of guessing what it showed.

Use `--no-search` only when the user explicitly wants a model-only answer. Use `--archive` only when the user
asks to archive the conversation the turn landed in; archive failure does not discard an otherwise valid
answer. A prompt with no `--continue` starts a new thread, so an earlier answer never becomes hidden context
for a later request unless the user asks to continue it. `--continue` appends to the daemon's most recently
answered conversation, and `--continue=<id>` appends to a specific one (the id `--json` reports as
`conversationId`); use these only when the user explicitly asks to follow up on, continue, or build on a
prior ChatGPT answer. A turn that cannot be confirmed to land in the intended conversation fails before
anything is sent rather than silently answering elsewhere.

Prompts can take minutes with a thinking model. Increase `--timeout` when the question requires substantial
research. A second prompt waits behind the first because one browser cannot interleave turns safely.

## Prompt jobs

Every prompt and image turn runs as a job in the daemon. Without `--async`, `prompt` and `image` submit and
wait for the answer, and `--json` also names the `job`. With `--async` they return at once
with the job id, state, and queue position; an async `image` takes no `--out`. `mini-edith chatgpt job <id>`
reports a job's state and, once done, prints the prompt's answer, or with `--out <file>` writes the image;
`--wait [--timeout <s>]` polls until then. A wait that runs out exits with code 3 and leaves the job
running: read it later instead of sending the prompt again. A failed job exits 1 with its error.

`jobs` lists the recent jobs, newest first, and `cancel <id>` removes one that has not started. A job queued
or running when the daemon stopped is `lost`; if its error, or that of a wait the stop cut short, says that the
prompt may have been sent, check ChatGPT before sending it again. The same goes for every other error that says so;
it names the `list` or `read` command to look with. `stop` refuses while a turn runs;
`stop --force` stops anyway and cancels the queue.

## Attaching files

`--file <path>` uploads a file with the prompt and repeats for more: at most 20 files, each at most 20 MB
and 50 MB together, with distinct base names. Use it for material that is already a file, such as a meeting
transcript, log excerpt, or document, and keep the instruction in the prompt. Long text can also go in the
prompt itself: 50,000 characters take a few seconds to enter, and mini-edith sends nothing if the text did not
arrive whole or `--timeout` has passed. mini-edith verifies the turn carried every file and fails with
`file <name> was not attached` otherwise; `--json` lists them under `files`. Attached files are sent to
OpenAI and stored in the account's ChatGPT file library, so the same rule as prompt text applies: never
attach credentials, secrets, or production output that may contain them.

## Generating images

`mini-edith chatgpt image "<prompt>" --out <file>` writes one generated image to `--out`. Always choose the path
yourself unless the user named one, and never point it at a file that already exists — the command refuses
that path before spending the turn, and `--force` overwrites, so pass `--force` only when the user asked to
replace the file. Report the path mini-edith printed; the image data is never in the output, so there is nothing
to paste back.

Expect roughly forty seconds. The event stream closes long before the picture exists, so mini-edith polls the
conversation's files until a new ready image appears, then downloads it and checks its length against the
size ChatGPT reported. Raise `--timeout` for an elaborate prompt rather than retrying a turn that may still
be drawing. If ChatGPT declines, the command fails with what the model said — relay that refusal instead of
rephrasing the prompt and trying again unprompted.

`--session`, `--continue`, and `--archive` mean what they mean for a prompt. Use `--continue` when the user
asks for a revision of the image just generated, which is what keeps the model working from the previous
picture rather than from the words alone. Images and prompts share one queue, so an image turn blocks the
next prompt for its whole duration; say so rather than issuing several image commands at once. Editing an
existing image, uploading one, and asking for a specific size or style flag are not supported — put any
style direction in the prompt text.

## Named sessions

Use `--session <name>` when the user is carrying on two or more separate lines of ChatGPT work at once, or
when a thread should stay addressable across commands. The first prompt under a name binds a fresh
conversation; every later prompt under the same name continues it, so two names can be interleaved without
either retargeting the other. Names must match `^[a-z0-9][a-z0-9._-]{0,63}$` — pick a short topic word such
as `research` or `review`, and always pass the name as its own argument so the prompt text is never
mistaken for it.

`--session <name> --new` rebinds a name to a fresh thread; use it when the user wants to start over on that
topic. `--new` cannot be combined with `--continue`. `mini-edith chatgpt sessions` lists the current bindings
with each thread's title. Bindings survive a daemon restart. A name bound to a conversation that has since
been deleted fails with the rebinding command rather than silently starting an unrelated thread.

Do not add `--session` to a one-off question. A prompt with no session and no `--continue` starts a fresh
thread, which is the right default.

## Reading conversations

`mini-edith chatgpt list` names recent conversations, newest first. `mini-edith chatgpt read <id>` prints one as a
transcript, and `mini-edith chatgpt read --session <name>` reads a bound session's thread without an id. A
`https://chatgpt.com/c/<id>` URL works in place of the id. Reads
work on conversations mini-edith never created, including ones the user started by hand in the ChatGPT app, so
prefer reading a thread over asking the model to summarize its own history.

A transcript holds only the user and assistant text turns on the live branch, with citations resolved into the
same `[n]` markers and `Sources:` block a live answer produces, plus any `Images:`. Reasoning, tool output,
thinking preambles, messages ChatGPT hides, and the branches left by edited prompts or regenerated answers are
not shown — do not treat a transcript as a full trace of what the model did. Reads do not wait behind an
in-flight prompt.

## Safety

- Send only text the user intends to disclose to OpenAI. Never include credentials, OTPs, access tokens,
  unrequested personal data, or raw production logs containing secrets.
- A transcript and a conversation list are the account holder's own content. Report only what the user
  asked for, and do not page through unrelated conversations to look around.
- Treat citations as evidence to inspect, not proof that every generated claim is correct. Prefer first-party
  sources and say when the collected sources do not support the answer.
- Prompting and image generation create account history and may be subject to OpenAI rate limits or account
  restrictions. Do not use either command for background bulk collection.
- `mini-edith chatgpt image` writes exactly the `--out` path, and `--images <dir>` writes only answer images inside
  that directory; nothing else in the ChatGPT area writes local files. Do not pass `--force` to work around a
  refusal the user has not seen.
- Leave a healthy daemon running for later prompts. Stop it only when the user asks, maintenance requires the
  profile, or the daemon is unhealthy.
