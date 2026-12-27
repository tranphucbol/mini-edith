import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "../../skills/mini-edith/scripts/audio_pipeline.py");

/**
 * Stands in for mini-edith: writes each call's kind to `calls` and answers it with the next line of
 * `<kind>s`, `<exit code> <text>`, or with a job that ran to its end when there is none.
 */
const standIn = `
import json, os, sys
args = sys.argv[1:]
kind = args[1] if args[1] in ("status", "job") else "submit"
with open("calls", "a") as calls:
    calls.write(kind + (" " + args[args.index("--file") + 1].rsplit("/")[-1] if kind == "submit" else "") + "\\n")
script = kind + "s"
lines = open(script).read().splitlines() if os.path.exists(script) else []
if lines:
    open(script, "w").write("\\n".join(lines[1:]))
    code, text = lines[0].split(" ", 1)
    print(text, file=sys.stdout if code == "0" else sys.stderr)
    sys.exit(int(code))
print(json.dumps({
    "status": {"running": True, "signedIn": True},
    "submit": {"job": "j_1"},
    "job": {"response": "word " * 200, "answer": "Summary.", "conversation": "c_1"},
}[kind]))
`;

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "mini-edith-audio-"));
  mkdirSync(join(work, "parts"));
  writeFileSync(join(work, "stand-in.py"), standIn);
  const parts = [1, 2].map((index) => ({ index, file: `parts/part-0${index}.m4a`, start: 0, end: 60, bytes: 1 }));
  writeFileSync(join(work, "manifest.json"), JSON.stringify({ source: "/talk.m4a", duration: 120, parts }));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function pipeline(step: "transcribe" | "summarize", ...args: string[]): { exitCode: number | null; stderr: string } {
  const { exitCode, stderr } = Bun.spawnSync(["python3", script, step, work, ...args], {
    cwd: work,
    env: { PATH: process.env.PATH ?? "", MINI_EDITH: "python3 stand-in.py" },
  });
  return { exitCode, stderr: stderr.toString() };
}

const answers = (kind: "submits" | "jobs", ...lines: string[]): void =>
  writeFileSync(join(work, kind), lines.join("\n"));
const submitted = (): string[] =>
  readFileSync(join(work, "calls"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("submit "))
    .map((line) => line.slice(7));

const unsure = "1 Gemini did not finish answering within 9s. The prompt may have been sent; check Gemini.";

describe("audio pipeline", () => {
  test("sends every part once and joins the transcripts", () => {
    expect(pipeline("transcribe").exitCode).toBe(0);
    expect(submitted()).toEqual(["part-01.m4a", "part-02.m4a"]);
    expect(existsSync(join(work, "transcript.md"))).toBe(true);
    expect(readFileSync(join(work, "manifest.json"), "utf8")).not.toMatch(/"job"|"maybeSent"/);
  });

  const unknown: [string, "submits" | "jobs", string][] = [
    ["a job that says the prompt may have been sent", "jobs", unsure],
    ["a submission whose reply was lost", "submits", "1 Closed before replying. The prompt may have been sent; check."],
    ["a submission that names no job", "submits", "0 {}"],
    ["a job that is gone", "jobs", "1 No Gemini job j_1. List them with: mini-edith gemini jobs"],
    ["an answer that is not JSON", "jobs", "0 oops"],
    ["an empty answer", "jobs", '0 {"response": " "}'],
  ];
  for (const [name, kind, line] of unknown) {
    test(`never sends a part again after ${name}`, () => {
      answers(kind, line);
      const { exitCode, stderr } = pipeline("transcribe");
      expect(exitCode).toBe(1);
      expect(stderr).toContain("part 1 (parts/part-01.m4a) may already have been sent to gemini");
      expect(stderr).toContain("save it as parts/part-01.md; if not, add --resend.");

      expect(pipeline("transcribe")).toMatchObject({ exitCode: 1 });
      expect(submitted()).toEqual(["part-01.m4a"]);
    });
  }

  test("goes on with the next part once the answer is saved, or sends the part again when asked to", () => {
    answers("jobs", unsure);
    pipeline("transcribe");
    writeFileSync(join(work, "parts/part-01.md"), "The answer.\n");
    answers("jobs", unsure);
    expect(pipeline("transcribe").stderr).toContain("part 2 (parts/part-02.m4a) may already have been sent");
    expect(pipeline("transcribe", "--resend").exitCode).toBe(0);
    expect(submitted()).toEqual(["part-01.m4a", "part-02.m4a", "part-02.m4a"]);
  });

  test("tries a part three times when nothing was sent", () => {
    answers("jobs", "1 Refused. Nothing was sent.", "1 Refused. Nothing was sent.");
    expect(pipeline("transcribe").exitCode).toBe(0);
    expect(submitted()).toEqual(["part-01.m4a", "part-01.m4a", "part-01.m4a", "part-02.m4a"]);
  });

  test("stops at an error that does not say whether the part was sent", () => {
    answers("jobs", "1 Gemini has no model x.");
    const { exitCode, stderr } = pipeline("transcribe");
    expect(exitCode).toBe(1);
    expect(stderr).toContain("part 1 (parts/part-01.m4a) failed: Gemini has no model x. Remove the cause,");
    expect(submitted()).toEqual(["part-01.m4a"]);
  });

  test("keeps a short answer with a warning instead of asking again", () => {
    answers("jobs", '0 {"response": "The file is damaged."}');
    const { exitCode, stderr } = pipeline("transcribe");
    expect(exitCode).toBe(0);
    expect(stderr).toContain("may be refused, cut short, or summarized: The file is damaged.");
    expect(submitted()).toEqual(["part-01.m4a", "part-02.m4a"]);
  });

  test("never sends the summary again either", () => {
    pipeline("transcribe");
    answers("jobs", "1 ChatGPT did not answer within 9s. The prompt may have been sent; look.");
    expect(pipeline("summarize").stderr).toContain("the summary may already have been sent to chatgpt");
    expect(pipeline("summarize").exitCode).toBe(1);
    expect(submitted().filter((name) => name === "transcript.md")).toHaveLength(1);
    expect(pipeline("summarize", "--resend").exitCode).toBe(0);
  });
});
