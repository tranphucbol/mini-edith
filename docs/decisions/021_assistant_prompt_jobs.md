# 021: Assistant Prompt Jobs

Status: Accepted

## Decision

Every ChatGPT, Gemini, and Perplexity turn runs as a job in its daemon. A `submit` frame carries the prompt or image
request, and the daemon answers `{ kind: "submitted", job }` as soon as the job is recorded, then runs it in
its single-page queue. `job { id }` reads one job, `jobs { limit }` lists the jobs newest first, and `cancel {
id }` drops a job that is still `queued`; a running turn is refused with `PRECONDITION_FAILED`, since the page
cannot abandon a turn half sent. A job's state is `queued`, `running`, `done`, `failed`, `cancelled`, or
`lost`. Its id is `j_` followed by 16 hexadecimal digits from a random source, and a queued job reports its
`position` (1 is next). A failed job keeps its error code and message, the conversation the turn reached, and,
for `GEMINI_NOT_GROUNDED`, the answer that was not grounded. `status` and `stop` are answerable at any
protocol version.

The daemon writes each job as `<data root>/<area>-jobs/<id>.json`, such as `<data root>/chatgpt-jobs/<id>.json`,
mode 0600 in a 0700 directory, written atomically on every change. A ChatGPT image is written beside its
record as `<id>.<ext>` and read back only on request, so a job read stays small. On start and after each
job finishes, the daemon keeps the newest 100 records no older than seven days and removes the rest, with
their images. On start, a job recorded `queued` or `running` becomes `lost` with the message "the daemon
stopped before this turn finished", keeping the conversation it had reached. A running turn may or may not
have been sent and resubmitting it blindly could duplicate it, so its message adds that the prompt may have
been sent and to check the assistant before rerunning it. A wait whose read fails says the same.

`status` reports `queued` (count) and `job` (the running id). `stop` refuses with `BUSY` while a turn
runs, naming the job, unless `force` is set; a forced stop cancels the queued jobs before it shuts down.

The CLI adds `prompt --async` (and `chatgpt image --async`, which takes no `--out`), printing the job id,
state, and position; `job <id> [--wait] [--timeout <s>]`, which prints the state of a pending job, the
blocking command's own output once it is done (for an image, with `--out <file> [--force]`), and the error
with exit code 1 once it failed; `jobs [--limit 20]`; and `cancel <id>`. `--wait` polls every two seconds; a
wait that runs out prints `job <id> is still <state>; read it later with: mini-edith <area> job <id>`, exits 3,
and leaves the job alone. The blocking `prompt` and `image` are submit plus wait, and name the job
under `--json`.

The direct `prompt` and `image` socket frames are answered as a job the daemon waits on itself. The bundled
audio pipeline submits each part and the summary with `--async`, keeps the job id in `manifest.json` until the
answer is saved, and on a rerun reads that job instead of sending the part again. It retries by itself only after an
error that says that nothing was sent. A turn that may have been sent without its answer arriving is marked in
`manifest.json`, and only `--resend` sends it again.

## Rationale

A Gemini transcription or a long ChatGPT summary takes many minutes, longer than an agent's command timeout.
If the turn lived only in one socket round trip, a caller that gave up would lose the answer even though the
daemon finished the turn and the conversation held it, and the only retry would be to send the prompt again,
paying for the turn twice and splitting a transcript across two threads.

The jobs live in the daemon because the turn already runs there: the daemon owns the page and its queue, and
is the only process that knows when a turn started and ended. Persisting the records lets a reader that comes
back after a restart learn what happened instead of meeting `NOT_FOUND`, and marking interrupted jobs `lost`
rather than resuming them avoids sending a turn twice. Retention bounds the prompts and answers kept on disk,
which are as private as the conversations themselves. Building the blocking commands on the same path keeps
one execution path.

## Consequences

- An agent can submit a turn, do other work, and read the answer later, and a wait that times out does
  not cost the turn. A caller that passes no `--async` simply blocks.
- Prompts and answers also live on disk for up to seven days in the data root, readable only by the
  user; the daemon removes them by age and count.
- A daemon restart loses queued work by design; the caller resubmits after reading the conversation id a
  `lost` job reports.
- Jobs do not move between data roots or survive pruning; a caller that waits longer than the retention
  period reads `NOT_FOUND`.
