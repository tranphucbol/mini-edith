import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogRecord } from "@/core/debug.ts";
import { MiniEdithError } from "@/core/errors.ts";
import {
  AssistantJobs,
  JobStore,
  lostJobMessage,
  maxJobAgeMs,
  maxJobRecords,
  memoryJobStore,
  withPartialReply,
  type JobRecord,
  type JobRecordStore,
} from "@/services/assistant/jobs.ts";
import { JobWaitTimeout, settledReply, waitForJob } from "@/services/assistant/wait.ts";

async function withDirectory(body: (directory: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "mini-edith-jobs-"));
  try {
    await body(join(root, "gemini-jobs"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function record(id: string, overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id,
    area: "gemini",
    kind: "prompt",
    state: "done",
    submittedAt: "2026-11-14T00:00:00.000Z",
    finishedAt: "2026-11-14T00:00:10.000Z",
    request: { prompt: "hi" },
    reply: { answer: "hello" },
    ...overrides,
  };
}

/** A queue that runs each task in order, as a daemon's turn queue does. */
function serialQueue(): (task: () => Promise<void>) => Promise<void> {
  let tail = Promise.resolve();
  return (task) => {
    const next = tail.then(task, task);
    tail = next.catch(() => undefined);
    return next;
  };
}

interface Turn {
  text: string;
  fail?: Error;
}

function jobs(
  options: {
    store?: JobRecordStore;
    run?: (payload: Turn) => Promise<string>;
    now?: () => Date;
  } = {},
) {
  let counter = 0;
  return new AssistantJobs<Turn, { text: string }, string>({
    area: "gemini",
    store: options.store ?? memoryJobStore(),
    enqueue: serialQueue(),
    run: async (payload) => {
      if (payload.fail) throw payload.fail;
      return options.run ? options.run(payload) : `answer to ${payload.text}`;
    },
    describe: (payload) => ({ kind: "prompt", session: "default", request: { text: payload.text } }),
    now: options.now,
    newId: () => `j_${(++counter).toString(16).padStart(16, "0")}`,
  });
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe("JobStore", () => {
  test("writes one owner-only record per job in an owner-only directory and reads it back", async () => {
    await withDirectory(async (directory) => {
      const store = new JobStore({ directory, area: "gemini" });
      await store.write(record("j_0000000000000001"));
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      expect((await stat(join(directory, "j_0000000000000001.json"))).mode & 0o777).toBe(0o600);
      expect(await store.load()).toEqual([record("j_0000000000000001")]);
      expect(await readdir(directory)).toEqual(["j_0000000000000001.json"]);
    });
  });

  test("skips a corrupt or foreign file with a warning that quotes none of it", async () => {
    await withDirectory(async (directory) => {
      const warnings: unknown[] = [];
      const store = new JobStore({
        directory,
        area: "gemini",
        logger: {
          log: (entry: LogRecord) => {
            warnings.push(entry);
          },
        },
      });
      await store.write(record("j_0000000000000001"));
      await writeFile(join(directory, "j_0000000000000002.json"), "{ secret prompt text");
      await writeFile(join(directory, "j_0000000000000003.json"), JSON.stringify(record("j_00000000000000ff")));
      await writeFile(join(directory, "notes.json"), "{}");
      expect((await store.load()).map((entry) => entry.id)).toEqual(["j_0000000000000001"]);
      expect(warnings).toHaveLength(2);
      expect(JSON.stringify(warnings)).not.toContain("secret prompt text");
    });
  });

  test("removes a job's record together with the file its turn produced", async () => {
    await withDirectory(async (directory) => {
      const store = new JobStore({ directory, area: "gemini" });
      await store.write(record("j_0000000000000001"));
      const path = await store.writeArtifact("j_0000000000000001", "png", new Uint8Array([1, 2, 3]));
      expect([...(await store.readArtifact(path))]).toEqual([1, 2, 3]);
      await expect(store.readArtifact("/etc/passwd")).rejects.toThrow("outside its directory");
      await store.remove("j_0000000000000001");
      expect(await readdir(directory)).toEqual([]);
    });
  });
});

describe("AssistantJobs", () => {
  test("replies to a submit at once, runs the turn, and keeps the reply", async () => {
    const turn = gate();
    const runner = jobs({ run: async (payload) => (await turn.opened, `answer to ${payload.text}`) });
    await runner.start();
    const first = await runner.submit({ text: "one" });
    const second = await runner.submit({ text: "two" });
    expect(first).toEqual(expect.objectContaining({ id: "j_0000000000000001", state: "queued", position: 1 }));
    expect(second.position).toBe(2);
    expect(runner.queued()).toBe(1);
    expect(runner.running()).toBe(first.id);
    expect(runner.get(first.id).state).toBe("running");
    expect(runner.get(second.id)).toEqual(expect.objectContaining({ state: "queued", position: 2 }));

    turn.open();
    const done = await runner.settled(second.id);
    expect(done).toEqual(expect.objectContaining({ state: "done", reply: "answer to two", request: { text: "two" } }));
    expect(runner.get(first.id).reply).toBe("answer to one");
    expect(runner.list(10).map((entry) => entry.id)).toEqual([second.id, first.id]);
    expect(runner.list(10)[0]).not.toHaveProperty("reply");
  });

  test("answers NOT_FOUND for a missing job, naming the command that lists them", async () => {
    const runner = jobs();
    await runner.start();
    const missing = "j_00000000000000ff";
    const failure = (() => {
      try {
        runner.get(missing);
      } catch (error) {
        return error;
      }
    })();
    expect((failure as MiniEdithError).code).toBe("NOT_FOUND");
    expect((failure as MiniEdithError).message).toBe(
      `No Gemini job ${missing}. List them with: mini-edith gemini jobs`,
    );
    await expect(runner.cancel(missing)).rejects.toThrow(`No Gemini job ${missing}`);
  });

  test("stores a failure with its code, keeping an answer the turn refused", async () => {
    const runner = jobs();
    await runner.start();
    const refused = new MiniEdithError("GEMINI_NOT_GROUNDED", "not grounded", { area: "gemini" });
    const { id } = await runner.submit({ text: "x", fail: withPartialReply(refused, "the answer") });
    const failed = await runner.settled(id);
    expect(failed).toEqual(
      expect.objectContaining({
        state: "failed",
        error: { message: "not grounded", code: "GEMINI_NOT_GROUNDED" },
        reply: "the answer",
      }),
    );
    expect(() => settledReply("gemini", failed)).toThrow("not grounded");
  });

  test("cancels a queued job, refuses a running one, and cancels the queue on a forced stop", async () => {
    const turn = gate();
    const runner = jobs({ run: async () => (await turn.opened, "done") });
    await runner.start();
    const first = await runner.submit({ text: "one" });
    const second = await runner.submit({ text: "two" });
    const third = await runner.submit({ text: "three" });

    await expect(runner.cancel(first.id)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect((await runner.cancel(second.id)).state).toBe("cancelled");
    expect(runner.get(third.id).position).toBe(2);
    await runner.cancelQueued();
    expect(runner.get(third.id).state).toBe("cancelled");
    turn.open();
    expect((await runner.settled(first.id)).state).toBe("done");
    expect(() => settledReply("gemini", runner.get(second.id))).toThrow("was cancelled");
  });

  test("marks a previous daemon's unfinished jobs lost and keeps their conversation", async () => {
    await withDirectory(async (directory) => {
      const store = new JobStore({ directory, area: "gemini" });
      await store.write(record("j_0000000000000001", { state: "running", conversation: "c_1", reply: undefined }));
      await store.write(record("j_0000000000000002", { state: "queued", position: 1, reply: undefined }));
      await store.write(record("j_0000000000000003"));
      const runner = jobs({ store, now: () => new Date("2026-11-14T01:00:00.000Z") });
      await runner.start();
      const lost = runner.get("j_0000000000000001");
      expect(lost).toEqual(
        expect.objectContaining({
          state: "lost",
          conversation: "c_1",
          finishedAt: "2026-11-14T01:00:00.000Z",
          error: {
            message: `${lostJobMessage}. The prompt may have been sent; look for it with \`mini-edith gemini list\` before sending it again.`,
            code: "UPSTREAM_ERROR",
          },
        }),
      );
      // Still queued, so it was not sent.
      expect(runner.get("j_0000000000000002").error?.message).toBe(lostJobMessage);
      expect(runner.get("j_0000000000000002")).not.toHaveProperty("position");
      expect(runner.get("j_0000000000000003").state).toBe("done");
      const reloaded = await store.load();
      expect(reloaded.find((entry) => entry.id === "j_0000000000000002")?.state).toBe("lost");
      expect(() => settledReply("gemini", lost)).toThrow(lostJobMessage);
    });
  });

  test("prunes to the newest records and drops finished ones older than a week", async () => {
    await withDirectory(async (directory) => {
      const store = new JobStore({ directory, area: "gemini" });
      const now = Date.parse("2026-11-14T00:00:00.000Z");
      const at = (offset: number) => new Date(now - offset).toISOString();
      await store.write(
        record("j_00000000000000aa", { submittedAt: at(maxJobAgeMs + 2), finishedAt: at(maxJobAgeMs + 1) }),
      );
      for (let index = 0; index < maxJobRecords + 1; index += 1) {
        const id = `j_${index.toString(16).padStart(16, "0")}`;
        await store.write(record(id, { submittedAt: at(1_000 * (maxJobRecords + 1 - index)), finishedAt: at(1) }));
      }
      const runner = jobs({ store, now: () => new Date(now) });
      await runner.start();
      const kept = await store.load();
      expect(kept).toHaveLength(maxJobRecords);
      expect(kept.map((entry) => entry.id)).not.toContain("j_00000000000000aa");
      expect(kept.map((entry) => entry.id)).not.toContain("j_0000000000000000");
    });
    // Each of the 102 records is fsynced, which takes several seconds on a slow disk.
  }, 30_000);
});

describe("waitForJob", () => {
  const pending = (state: JobRecord["state"]) => record("j_0000000000000001", { state, reply: undefined });

  test("polls until the job finishes", async () => {
    const states: JobRecord["state"][] = ["queued", "running", "done"];
    const slept: number[] = [];
    const job = await waitForJob({
      area: "gemini",
      id: "j_0000000000000001",
      read: async () => (states.length > 1 ? pending(states.shift()!) : record("j_0000000000000001")),
      pollMs: 50,
      sleep: async (ms) => void slept.push(ms),
    });
    expect(job.state).toBe("done");
    expect(slept).toEqual([50, 50]);
  });

  test("times out with the command that reads the job later, without cancelling it", async () => {
    let clock = 0;
    let reads = 0;
    const failure = await waitForJob({
      area: "chatgpt",
      id: "j_0000000000000001",
      read: async () => (reads++, pending("running")),
      timeoutMs: 100,
      pollMs: 40,
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(JobWaitTimeout);
    expect((failure as Error).message).toBe(
      "job j_0000000000000001 is still running; read it later with: mini-edith chatgpt job j_0000000000000001",
    );
    expect(reads).toBe(4);
  });

  test("says that the prompt may have been sent when the daemon stops during the wait", async () => {
    const waitThrough = (error: Error) => {
      const reads = [async () => pending("running"), async () => Promise.reject(error)];
      return waitForJob({
        area: "chatgpt",
        id: "j_0000000000000001",
        read: () => reads.shift()!(),
        sleep: async () => undefined,
      }).catch((caught: unknown) => caught as MiniEdithError);
    };
    const warning =
      "The prompt may have been sent; look for it with `mini-edith chatgpt list` before sending it again.";
    expect(await waitThrough(new MiniEdithError("CHATGPT_NOT_RUNNING", "Start it."))).toMatchObject({
      code: "CHATGPT_NOT_RUNNING",
      message: `${warning} Start it.`,
    });
    expect(await waitThrough(new Error("closed"))).toMatchObject({ message: `${warning} closed` });
    // No such job: nothing is in doubt.
    expect(await waitThrough(new MiniEdithError("NOT_FOUND", "No job"))).toMatchObject({ message: "No job" });
  });
});
