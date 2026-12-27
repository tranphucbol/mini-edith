# Audio transcripts

Use this guide when the user asks to transcribe a recording (a meeting, lecture, call, or interview, in any
audio or video format ffmpeg reads) or to turn one into notes or a summary. Gemini transcribes the audio and
ChatGPT summarizes the transcript, both through mini-edith; read [Gemini](gemini.md) and [ChatGPT](chatgpt.md)
for what those commands send and to whom.

`scripts/audio_pipeline.py`, beside this skill's `SKILL.md`, does the whole job with python3 and
`ffmpeg`/`ffprobe`. Each step can be rerun and writes into one work directory, by default
`<audio dir>/<audio name>.transcript/`:

```
manifest.json          source, duration, parts with their Gemini conversation and words per minute, summary conversation
parts/part-NN.m4a      16 kHz mono AAC at 48 kbps, about 21 MB per hour
parts/part-NN.md       Gemini's transcript of that part
transcript.md          every part joined, with "## Part k (start-end)" headings when split
summary.md             ChatGPT's summary
```

## Before running

1. Run `mini-edith gemini status --json` and `mini-edith chatgpt status --json`. The script starts a daemon
   that is not running, but signing in needs the user: for Gemini `signedIn=false` ask them to run `mini-edith
gemini auth`; for ChatGPT, to sign in in the window `mini-edith chatgpt serve` restores.
2. The recording goes to Google and its transcript to OpenAI. Confirm that is acceptable when the recording
   may hold confidential material the user did not mention.
3. Ask only what is missing and matters: the spoken language when not obvious, names and jargon that help
   spelling (`--context`), and what the summary should focus on (`--instructions`).

## Run

```sh
S=<skill dir>/scripts/audio_pipeline.py
python3 "$S" run "<audio>" [--language Spanish] [--context "names, products"] [--model <name>] [--no-summary]
```

Run it in the background for recordings over about ten minutes and wait for it to finish; it logs progress to
standard error and prints the work directory. Rough times: preparing takes seconds, Gemini about 30-60 s
per 20-minute part, and ChatGPT a few seconds to enter the prompt plus the time it takes to answer.

Run the steps one at a time to redo one, for example to summarize again with other instructions:

```sh
python3 "$S" prepare "<audio>" [--out DIR] [--segment-minutes 20] [--max-unsplit-minutes 30] [--snap-seconds 90]
python3 "$S" transcribe DIR [--model <name>] [--language ...] [--context ...] [--independent] [--force]
python3 "$S" summarize DIR [--instructions "..."] [--language English] [--summary-timeout 1800]
```

- `--model` is a name `mini-edith gemini models` lists; without it Gemini uses the account's selected model.
  Prefer a stronger model than `flash-lite` for long or noisy audio.
- A recording up to `--max-unsplit-minutes` stays whole. A longer one is cut into parts of about
  `--segment-minutes`, each cut moved up to `--snap-seconds` to the quietest moment nearby. A part over
  19 MB is refused, since Gemini takes 20 MB per file; lower `--segment-minutes` then.
- Parts are transcribed in one Gemini conversation so speaker labels stay consistent; `--independent` gives
  each part its own conversation.
- The summary is one ChatGPT turn that uploads `transcript.md` with `--file`, up to 20 MB. ChatGPT keeps the
  upload in the account's file library. Layout components ChatGPT sometimes answers with (`<box>`, `<text>`,
  `<caption>`, `<icon>`) are turned into plain Markdown in `summary.md`.
- Each Gemini part and the ChatGPT summary are submitted with `--async`, and the job id is kept in
  `manifest.json` (`parts[].job`, `summary.job`) until the answer is saved. A run interrupted while waiting,
  or stopped with Ctrl-C, resumes by reading that job on the next run instead of sending the part again.
- The script retries a part, up to three times, only when mini-edith says that nothing was sent. A turn that may
  have been sent without its answer arriving is marked `maybeSent` and never sent again unless you pass `--resend`.
- Existing parts and transcripts are reused; `--force` redoes the step. Set `MINI_EDITH` to run another
  mini-edith build, such as `MINI_EDITH="node /path/to/dist/mini-edith.js"`.

## Check the result

- Each part logs its word count. A warning under 60 words per minute usually means Gemini summarized or
  skipped, or refused the file; the warning shows how the answer starts. Delete that `parts/part-NN.md` and run
  `transcribe DIR` again, optionally with a stronger
  `--model`.
- A last part that stops mid-sentence may be where the recording ends; check the final minute with
  `ffmpeg -sseof -60` before retrying.
- Gemini does not reliably add timestamps; the part headings give coarse positions.
- Report the paths of `transcript.md` and `summary.md`, the duration, parts, and words, and the summary or its
  key points.

## Errors

- `mini-edith gemini serve is not running`, or not signed in: see "Before running".
- `Gemini usage limit reached`: wait, or choose another `--model`.
- `part N ... may already have been sent`: look in the conversation the error names, or in the newest one of
  `mini-edith gemini list`. If the transcript is there, save it as `parts/part-NN.md`; if not, add `--resend`. Then
  run the command again without `--force`; finished parts are kept.
- `part N ... failed`: the error names a cause and does not say that the part was sent. Remove the cause, then run
  the command again without `--force`.
- `job ... is still running after ...s; rerun to keep waiting`: the turn is still running in the daemon; run
  the same command again and it waits for that job rather than resubmitting.
- A ChatGPT turn timing out on a long transcript: raise `--summary-timeout` (at most 3600).
