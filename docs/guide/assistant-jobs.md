# Prompt jobs

A turn can take many minutes, longer than an agent's command may wait. Each ChatGPT, Gemini, and
Perplexity daemon therefore runs every prompt and image as a job: it records the turn, replies with a job id at
once, and runs it in its queue. Submit with `--async`, then read it whenever convenient:

```sh
mini-edith gemini prompt "transcribe this recording" --file part-01.m4a --async --json
mini-edith gemini job <job id> --wait --timeout 60 --json
mini-edith gemini jobs
mini-edith gemini cancel <job id>
mini-edith chatgpt prompt "summarise this lecture" --file transcript.md --no-search --async
mini-edith chatgpt image "a red origami crane" --async
mini-edith chatgpt job <job id> --wait --out crane.png
mini-edith chatgpt jobs --limit 5
mini-edith chatgpt cancel <job id>
mini-edith perplexity prompt "compare two Go web frameworks" --async
mini-edith perplexity job <job id> --wait
mini-edith perplexity jobs
mini-edith perplexity cancel <job id>
```

`--async` prints the job id, its state, and its place in the queue (`--json`: `{ job, state, position }`).
`job <id>` prints the state while the job is `queued` or `running`, the same output the blocking command
prints once it is `done`, and the error with exit code 1 once it has `failed`; `cancelled` and `lost` jobs
fail the same way. `--wait` polls every two seconds for up to `--timeout` seconds (default 300, at most
3600); a wait that runs out prints `job <id> is still running; read it later with: mini-edith <area> job <id>`
and exits with code 3, leaving the job alone. An image job writes its file only when read with
`--out <file>` (and `--force` to replace one). `jobs` lists the jobs newest first with `--limit` (default
20, at most 100), and `cancel <id>` drops a job that has not started; a running turn cannot be stopped
half way.

Without `--async`, `prompt` and `image` submit and wait, and `--json` also names the `job`. A blocking command
interrupted mid-wait leaves its job running; find it with `jobs`. The daemon keeps each job as a private file
in `<data root>/chatgpt-jobs/`, `<data root>/gemini-jobs/`, or `<data root>/perplexity-jobs/`, holding the
prompt and the answer, and keeps the newest 100 for at most seven days; a ChatGPT image is kept beside its job
until the record goes. A daemon restart keeps finished jobs, while those still queued or running become
`lost`, with their conversation id when the turn had reached one. The error of a job that was running, and of
a command whose wait the stop cut short, says that the prompt may have been sent: look at the conversation
before sending it again. `status` reports `queued` and the running `job`, and `stop` refuses while a turn
runs: `stop --force` stops anyway and cancels the queued jobs. See [decision
021](../decisions/021_assistant_prompt_jobs.md).
