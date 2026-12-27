#!/usr/bin/env python3
"""Split a recording, transcribe it with Gemini, and summarize the transcript with ChatGPT, through mini-edith.

Subcommands (each resumable; outputs land in one work directory):
  prepare    re-encode to small mono AAC and split long audio at quiet moments -> parts/part-NN.m4a, manifest.json
  transcribe send each part to `mini-edith gemini prompt --file --async`         -> parts/part-NN.md, transcript.md
  summarize  upload transcript.md to `mini-edith chatgpt prompt --file --async` -> summary.md
  run        all three in order

Each turn is submitted as a job whose id is kept in manifest.json until its answer is saved, so a rerun
after an interruption reads that job rather than sending the part again. A turn that may have been sent without
its answer arriving is never sent again unless --resend asks for it.

Set MINI_EDITH to override the command, e.g. MINI_EDITH="node /path/to/dist/mini-edith.js".
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import shlex
import subprocess
import sys
import time
from array import array
from pathlib import Path

GEMINI_MAX_FILE_BYTES = 20 * 1024 * 1024
SAFE_FILE_BYTES = 19 * 1024 * 1024
AUDIO_ARGS = ["-vn", "-ac", "1", "-ar", "16000", "-c:a", "aac", "-b:a", "48k"]
PCM_RATE = 8000
LOW_WORDS_PER_MINUTE = 60
TRANSCRIBE_ATTEMPTS = 3
CHATGPT_MAX_FILE_BYTES = 20 * 1024 * 1024
JOB_WAIT_SECONDS = 60
JOB_WAIT_TIMEOUT_EXIT = 3
JOB_GRACE_SECONDS = 120

TRANSCRIBE_FIRST = (
    "Transcribe this audio recording verbatim, in the language it is spoken; do not translate. "
    "Label speakers as Speaker 1, Speaker 2, and so on, or by name when a speaker is clearly named, "
    "and start a new paragraph at every change of speaker in the form **Speaker 1:** text. "
    "Cover the whole recording from start to end without summarizing, shortening, or skipping anything. "
    "Output only the transcript."
)
TRANSCRIBE_NEXT = (
    "Here is part {index} of {total} of the same recording; it continues right where the previous part ended. "
    "Transcribe it the same way, verbatim and complete, keeping the same speaker labels for the same voices. "
    "Output only the transcript of this part."
)
SUMMARY_DEFAULT = (
    "Summarize the meeting transcript in the attached file. Write in {language}. Structure it as: "
    "1) Overview (2-4 sentences); 2) Key points grouped by topic; 3) Decisions made; "
    "4) Action items with owner and deadline when the transcript states them; 5) Open questions and risks. "
    "Speaker labels were assigned automatically and may be inconsistent, so attribute statements to named people "
    "only when the transcript names them. Use only what the transcript says; do not invent details. "
    "Answer in plain Markdown only, without HTML or UI components."
)

# ChatGPT sometimes answers with its own layout components (<box>, <text>, <caption>, <icon>)
# that render only in its web app.
UI_TEXT = re.compile(r"<(text|caption)\b[^>]*>(.*?)</\1>", re.S)
UI_ICON = re.compile(r"<icon\b[^>]*/>")
UI_BOX = re.compile(r"^\s*</?box\b[^>]*>\s*$")


def plain_markdown(answer: str) -> str:
    text = UI_TEXT.sub(lambda m: f"*{m.group(2).strip()}*", answer)
    text = UI_ICON.sub("↓", text)
    out: list[str] = []
    depth = 0
    for line in text.splitlines():
        if UI_BOX.match(line):
            tag = line.strip()
            depth += -1 if tag.startswith("</") else 0 if tag.endswith("/>") else 1
            out.append("")
            continue
        # Box content is indented; Markdown would read it as a code block.
        out.append(line.strip() if depth > 0 else line)
    return re.sub(r"\n{3,}", "\n\n", "\n".join(out)).strip()


class PipelineError(Exception):
    """`sent` is False when mini-edith said that nothing was sent, True when the prompt may be out, else None."""

    def __init__(self, message: str, sent: bool | None = None) -> None:
        super().__init__(message)
        self.sent = sent


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def mini_edith_command() -> list[str]:
    return shlex.split(os.environ.get("MINI_EDITH", "mini-edith"))


def mini_edith_json(args: list[str]) -> object:
    proc = subprocess.run(mini_edith_command() + args + ["--json"], capture_output=True, text=True)
    return parsed_reply(args, proc)


def parsed_reply(args: list[str], proc: subprocess.CompletedProcess) -> object:
    if proc.returncode != 0:
        said = proc.stderr.strip() or proc.stdout.strip()
        # A job that is gone from the daemon's records may have sent its prompt before.
        sent = True if re.search(r"may have been sent|^No \w+ job ", said, re.M) else False if "Nothing was sent" in said else None
        detail = said.splitlines()
        raise PipelineError(detail[-1] if detail else f"{' '.join(args[:2])} exited {proc.returncode}", sent if said else True)
    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError as error:
        raise PipelineError(f"mini-edith {' '.join(args[:2])} printed no JSON: {proc.stdout[:200]}", True) from error


def run_job(area: str, command: list[str], record: dict, save, budget_seconds: float, resend: bool, name: str, answer: str) -> dict:
    """Submits `command` as a job, or resumes the one `record` names, and waits for its answer.

    The job id is saved in `record` before the wait, so an interrupted run resumes the same turn. It is
    dropped once the job has failed or its answer is saved, and kept when the wait runs out, so a rerun keeps
    waiting for the turn already running. `maybeSent` is set while a prompt may be out with no job to read it by, and
    then nothing is submitted without `resend`. `name` and `answer` say what was sent and where its answer goes.
    """

    def settle(sent: bool | None) -> None:
        record.pop("job", None)
        record.pop("maybeSent", None)
        if sent:
            record["maybeSent"] = True
        save()

    def stopped(error: PipelineError) -> PipelineError:
        if error.sent is False:
            return error
        if error.sent is None:
            return PipelineError(f"{name} failed: {error} Remove the cause, then run the command again without --force.")
        return PipelineError(
            f"{name} may already have been sent to {area}, so it is not sent again: {error} "
            f"Look for its answer with: mini-edith {area} list. If it is there, save it as {answer}; if not, add --resend. "
            "Then run the command again without --force.",
            True,
        )

    job = record.get("job")
    if job:
        log(f"  resuming {area} job {job}")
    else:
        if record.get("maybeSent") and not resend:
            raise stopped(PipelineError("an earlier run ended without its answer.", True))
        settle(True)
        try:
            job = first_row(mini_edith_json(command + ["--async"])).get("job")
            if not job:
                raise PipelineError(f"mini-edith {area} prompt --async printed no job id.", True)
        except PipelineError as error:
            settle(error.sent)
            raise stopped(error) from error
        record.pop("maybeSent")
        record["job"] = job
        save()
    deadline = time.monotonic() + budget_seconds
    args = [area, "job", job, "--wait", "--timeout", str(JOB_WAIT_SECONDS)]
    while True:
        proc = subprocess.run(mini_edith_command() + args + ["--json"], capture_output=True, text=True)
        if proc.returncode != JOB_WAIT_TIMEOUT_EXIT:
            break
        if time.monotonic() >= deadline:
            raise PipelineError(f"{area} job {job} is still running after {budget_seconds:.0f}s; rerun to keep waiting")
        log(f"  {area} job {job} still running ...")
    try:
        reply = first_row(parsed_reply(args, proc))
        if not str(reply.get("response") or reply.get("answer") or "").strip():
            raise PipelineError(f"{area} returned an empty answer.", True)
    except PipelineError as error:
        settle(error.sent)
        raise stopped(error) from error
    # Saved by the caller, together with the answer.
    record.pop("job", None)
    return reply


def first_row(value: object) -> dict:
    if isinstance(value, list):
        return value[0] if value else {}
    return value if isinstance(value, dict) else {}


def ensure_daemon(area: str, sign_in_hint: str) -> None:
    status = first_row(mini_edith_json([area, "status"]))
    if not status.get("running"):
        log(f"Starting mini-edith {area} serve ...")
        proc = subprocess.run(mini_edith_command() + [area, "serve"], capture_output=True, text=True)
        if proc.returncode != 0:
            raise PipelineError(f"mini-edith {area} serve failed: {proc.stderr.strip() or proc.stdout.strip()}")
        status = first_row(mini_edith_json([area, "status"]))
    if not status.get("signedIn"):
        raise PipelineError(f"{area} is not signed in. {sign_in_hint}")


def slug(text: str) -> str:
    value = re.sub(r"[^a-z0-9._-]+", "-", text.lower()).strip("-._")
    return (value or "audio")[:48]


def clock(seconds: float) -> str:
    seconds = int(round(seconds))
    return f"{seconds // 3600:02d}:{seconds % 3600 // 60:02d}:{seconds % 60:02d}"


def probe_duration(path: Path) -> float:
    proc = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        raise PipelineError(f"ffprobe could not read {path}: {proc.stderr.strip()}")
    return float(proc.stdout.strip())


def quietest_point(path: Path, target: float, window: float) -> float:
    """The quietest ~0.75 s within `window` seconds of `target`, so a cut falls between words.

    Relative rather than a fixed silence threshold: room recordings often never drop below -35 dB.
    """
    start = max(0.0, target - window)
    proc = subprocess.run(
        ["ffmpeg", "-v", "error", "-ss", f"{start:.3f}", "-t", f"{2 * window:.3f}", "-i", str(path),
         "-vn", "-ac", "1", "-ar", str(PCM_RATE), "-f", "s16le", "-"],
        capture_output=True,
    )
    samples = array("h")
    samples.frombytes(proc.stdout[: len(proc.stdout) // 2 * 2])
    frame = PCM_RATE // 4
    energies = [
        sum(s * s for s in samples[i : i + frame]) / frame for i in range(0, len(samples) - frame + 1, frame)
    ]
    if len(energies) < 3:
        return target
    best, best_score = target, None
    for i in range(1, len(energies) - 1):
        center = start + (i + 0.5) * frame / PCM_RATE
        energy = energies[i - 1] + energies[i] + energies[i + 1]
        score = energy * (1 + abs(center - target) / window)
        if best_score is None or score < best_score:
            best, best_score = center, score
    return best


def cut_points(path: Path, duration: float, segment: float, window: float) -> list[float]:
    count = math.ceil(duration / segment)
    return [quietest_point(path, duration * index / count, window) for index in range(1, count)]


def load_manifest(work: Path) -> dict:
    path = work / "manifest.json"
    if not path.exists():
        raise PipelineError(f"{path} does not exist; run prepare first")
    return json.loads(path.read_text())


def save_manifest(work: Path, manifest: dict) -> None:
    (work / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")


def prepare(args: argparse.Namespace) -> Path:
    source = Path(args.audio).expanduser().resolve()
    if not source.is_file():
        raise PipelineError(f"{source} is not a file")
    work = Path(args.out).expanduser().resolve() if args.out else source.parent / f"{source.stem}.transcript"
    parts_dir = work / "parts"
    parts_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = work / "manifest.json"
    if manifest_path.exists() and not args.force:
        manifest = load_manifest(work)
        if manifest.get("source") == str(source) and all((work / p["file"]).exists() for p in manifest["parts"]):
            log(f"Reusing prepared parts in {work} (pass --force to redo)")
            return work

    duration = probe_duration(source)
    segment = args.segment_minutes * 60
    if duration <= args.max_unsplit_minutes * 60:
        bounds = [0.0, duration]
    else:
        log(f"{clock(duration)} long; splitting into parts of about {args.segment_minutes:g} min at quiet moments ...")
        bounds = [0.0, *cut_points(source, duration, segment, args.snap_seconds), duration]

    parts = []
    for index, (start, end) in enumerate(zip(bounds, bounds[1:]), start=1):
        name = f"parts/part-{index:02d}.m4a"
        target = work / name
        log(f"Encoding part {index}/{len(bounds) - 1}: {clock(start)}-{clock(end)}")
        proc = subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-ss", f"{start:.3f}", "-i", str(source), "-t", f"{end - start:.3f}", *AUDIO_ARGS, str(target)],
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            raise PipelineError(f"ffmpeg failed on part {index}: {proc.stderr.strip()}")
        size = target.stat().st_size
        if size > SAFE_FILE_BYTES:
            raise PipelineError(
                f"part {index} is {size / 1e6:.1f} MB, over Gemini's {GEMINI_MAX_FILE_BYTES // (1024 * 1024)} MB limit; "
                "rerun prepare --force with a smaller --segment-minutes"
            )
        parts.append({"index": index, "file": name, "start": round(start, 3), "end": round(end, 3), "bytes": size})

    save_manifest(work, {"source": str(source), "duration": round(duration, 3), "parts": parts})
    log(f"Prepared {len(parts)} part(s) in {work}")
    return work


def words(text: str) -> int:
    return len(re.findall(r"\w+", text))


def transcribe(args: argparse.Namespace, work: Path) -> Path:
    manifest = load_manifest(work)
    parts = manifest["parts"]
    total = len(parts)
    session = args.session or slug(f"tx-{work.stem}")
    ensure_daemon("gemini", "Run: mini-edith gemini auth")
    extra = ""
    if args.language:
        extra += f" The recording is in {args.language}."
    if args.context:
        extra += f" Context that helps with names and terms: {args.context}"

    for part in parts:
        index = part["index"]
        out_md = work / f"parts/part-{index:02d}.md"
        if out_md.exists() and not args.force:
            log(f"Part {index}/{total} already transcribed")
            part.pop("maybeSent", None)
            continue
        if index == 1:
            prompt = TRANSCRIBE_FIRST + (f" This is part 1 of {total} of a longer recording." if total > 1 else "")
        else:
            prompt = TRANSCRIBE_NEXT.format(index=index, total=total)
        prompt += extra
        follow = ["--new"] if index == 1 or args.independent else ["--continue"]
        command = [
            "gemini", "prompt", prompt,
            "--file", str(work / part["file"]),
            "--session", session if not args.independent else slug(f"{session}-p{index}"),
            "--timeout", str(args.timeout),
            *follow,
        ]
        if args.model:
            command += ["--model", args.model]
        minutes = (part["end"] - part["start"]) / 60
        for attempt in range(1, TRANSCRIBE_ATTEMPTS + 1):
            started = time.monotonic()
            log(f"Transcribing part {index}/{total} ({clock(part['end'] - part['start'])}) with Gemini, attempt {attempt} ...")
            try:
                reply = run_job(
                    "gemini", command, part, lambda: save_manifest(work, manifest), args.timeout + JOB_GRACE_SECONDS,
                    args.resend, f"part {index} ({part['file']})", f"parts/{out_md.name}",
                )
                break
            except PipelineError as error:
                log(f"  failed after {time.monotonic() - started:.0f}s")
                if error.sent is not False:
                    raise
                if attempt == TRANSCRIBE_ATTEMPTS:
                    raise PipelineError(f"part {index} failed {attempt} times; rerun transcribe to resume: {error}") from error
                log(f"  {error}")
        text = str(reply["response"]).strip()
        rate = words(text) / minutes if minutes else 0
        part.update(
            conversation=reply.get("conversation"),
            model=reply.get("model"),
            modelName=reply.get("modelName"),
            words=words(text),
            wordsPerMinute=round(rate),
        )
        if rate < LOW_WORDS_PER_MINUTE:
            log(f"  warning: only {rate:.0f} words/min; the transcript of part {index} may be refused, cut short, or summarized: {text[:160]}")
        out_md.write_text(text + "\n")
        save_manifest(work, manifest)
        log(f"  {words(text)} words in {reply.get('elapsedMs', 0) / 1000:.0f}s, {reply.get('conversation')}")

    blocks = [f"# Transcript: {Path(manifest['source']).name}", "", f"Duration {clock(manifest['duration'])}, {total} part(s).", ""]
    for part in parts:
        if total > 1:
            blocks += [f"## Part {part['index']} ({clock(part['start'])}-{clock(part['end'])})", ""]
        blocks += [(work / f"parts/part-{part['index']:02d}.md").read_text().strip(), ""]
    transcript = work / "transcript.md"
    transcript.write_text("\n".join(blocks))
    log(f"Transcript: {transcript}")
    return transcript


def summarize(args: argparse.Namespace, work: Path) -> Path:
    manifest = load_manifest(work)
    parts = manifest["parts"]
    missing = [p["index"] for p in parts if not (work / f"parts/part-{p['index']:02d}.md").exists()]
    transcript = work / "transcript.md"
    if missing or not transcript.exists():
        raise PipelineError(f"parts {missing or 'all'} have no combined transcript yet; run transcribe first")
    ensure_daemon("chatgpt", "Run mini-edith chatgpt serve and sign in in the window it restores (see mini-edith chatgpt --help).")
    session = args.session or slug(f"sum-{work.stem}")
    language = args.language or "the same language as the transcript"
    instructions = args.instructions or SUMMARY_DEFAULT.format(language=language)

    started = time.monotonic()
    size = transcript.stat().st_size
    if size > CHATGPT_MAX_FILE_BYTES:
        raise PipelineError(f"{transcript} is {size} bytes, over ChatGPT's {CHATGPT_MAX_FILE_BYTES}-byte file limit")
    log(f"Summarizing {transcript.name} ({size} bytes) with ChatGPT ...")
    command = ["chatgpt", "prompt", instructions, "--file", str(transcript), "--no-search", "--session", session, "--new"]
    command += ["--timeout", str(args.summary_timeout)]
    record = manifest.setdefault("summary", {})
    reply = run_job(
        "chatgpt", command, record, lambda: save_manifest(work, manifest), args.summary_timeout + JOB_GRACE_SECONDS,
        args.resend, "the summary", "summary.md",
    )

    answer = plain_markdown(str(reply.get("answer", "")))
    if not answer:
        raise PipelineError("ChatGPT returned an empty summary")
    summary = work / "summary.md"
    summary.write_text(f"# Summary: {Path(manifest['source']).name}\n\n{answer}\n")
    record.update(conversation=reply.get("conversationId"), session=session)
    save_manifest(work, manifest)
    log(f"Summary: {summary} ({time.monotonic() - started:.0f}s, ChatGPT {reply.get('conversationId')})")
    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="step", required=True)

    def prepare_options(p: argparse.ArgumentParser) -> None:
        p.add_argument("audio", help="audio or video file")
        p.add_argument("--out", help="work directory (default: <audio dir>/<name>.transcript)")
        p.add_argument("--segment-minutes", type=float, default=20, help="target part length when splitting (default 20)")
        p.add_argument("--max-unsplit-minutes", type=float, default=30, help="keep recordings up to this long whole (default 30)")
        p.add_argument("--snap-seconds", type=float, default=90, help="how far a cut may move to land in a quiet moment (default 90)")

    def transcribe_options(p: argparse.ArgumentParser) -> None:
        p.add_argument("--model", help="Gemini model name from `mini-edith gemini models` (default: the account's selected one)")
        p.add_argument("--language", help="spoken language hint, e.g. Spanish; also the summary language")
        p.add_argument("--context", help="participant names, product names, or jargon that help spelling")
        p.add_argument("--independent", action="store_true", help="one Gemini conversation per part instead of one thread")
        p.add_argument("--timeout", type=int, default=1200, help="seconds per Gemini turn (default 1200)")

    def summarize_options(p: argparse.ArgumentParser) -> None:
        p.add_argument("--instructions", help="replace the default summary instructions")
        p.add_argument("--summary-timeout", type=int, default=1800, help="seconds per ChatGPT turn (default 1800)")

    def resend_option(p: argparse.ArgumentParser) -> None:
        p.add_argument("--resend", action="store_true", help="send a part or summary again that may have been sent before")

    p = sub.add_parser("prepare", help="re-encode and split")
    prepare_options(p)
    p.add_argument("--force", action="store_true", help="redo even if parts exist")

    p = sub.add_parser("transcribe", help="transcribe prepared parts with Gemini")
    p.add_argument("work", help="work directory from prepare")
    p.add_argument("--session", help="Gemini session name (default derived from the work directory)")
    p.add_argument("--force", action="store_true", help="retranscribe parts that already have a transcript")
    transcribe_options(p)
    resend_option(p)

    p = sub.add_parser("summarize", help="summarize transcript.md with ChatGPT")
    p.add_argument("work", help="work directory from prepare")
    p.add_argument("--session", help="ChatGPT session name (default derived from the work directory)")
    p.add_argument("--language", help="summary language (default: the transcript's)")
    summarize_options(p)
    resend_option(p)

    p = sub.add_parser("run", help="prepare, transcribe, and summarize")
    prepare_options(p)
    transcribe_options(p)
    summarize_options(p)
    resend_option(p)
    p.add_argument("--force", action="store_true", help="redo every step")
    p.add_argument("--no-summary", action="store_true", help="stop after the transcript")

    args = parser.parse_args()
    try:
        if args.step == "prepare":
            prepare(args)
        elif args.step == "transcribe":
            transcribe(args, Path(args.work).expanduser().resolve())
        elif args.step == "summarize":
            summarize(args, Path(args.work).expanduser().resolve())
        else:
            work = prepare(args)
            args.session = None
            transcribe(args, work)
            if not args.no_summary:
                summarize(args, work)
            print(work)
    except PipelineError as error:
        log(f"error: {error}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
