import { MiniEdithError } from "@/core/errors.ts";
import { isFinalJobState, jobFailure, type JobArea, type JobRecord, type JobState } from "./jobs.ts";

/** How often a waiting client reads its job back. */
export const defaultJobPollMs = 2_000;

/**
 * The wait ran out before the job reached a final state. The job keeps running in the daemon; the
 * message names the command that reads it later. See docs/decisions/021_assistant_prompt_jobs.md.
 */
export class JobWaitTimeout extends Error {
  constructor(
    readonly area: JobArea,
    readonly id: string,
    readonly state: JobState,
  ) {
    super(`job ${id} is still ${state}; read it later with: mini-edith ${area} job ${id}`);
    this.name = "JobWaitTimeout";
  }
}

export interface WaitForJobOptions<Request, Reply> {
  area: JobArea;
  id: string;
  /** Reads the job once. */
  read: () => Promise<JobRecord<Request, Reply>>;
  /** How long to wait in total; absent waits until the job finishes. */
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Polls a job until it reaches a final state and returns that record, whatever the state. A
 * timeout does not cancel the job.
 */
export async function waitForJob<Request, Reply>(
  options: WaitForJobOptions<Request, Reply>,
): Promise<JobRecord<Request, Reply>> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? delay;
  const pollMs = Math.max(1, options.pollMs ?? defaultJobPollMs);
  const deadline = options.timeoutMs === undefined ? undefined : now() + options.timeoutMs;
  for (;;) {
    const job = await options.read();
    if (isFinalJobState(job.state)) return job;
    const left = deadline === undefined ? pollMs : deadline - now();
    if (left <= 0) throw new JobWaitTimeout(options.area, options.id, job.state);
    await sleep(Math.min(pollMs, left));
  }
}

/**
 * The reply of a finished job, or the typed failure it ended with: a failed or lost job's stored error,
 * or a cancellation.
 */
export function settledReply<Request, Reply>(area: JobArea, job: JobRecord<Request, Reply>): Reply {
  if (job.state === "done" && job.reply !== undefined) return job.reply;
  if (job.state === "cancelled") {
    throw new MiniEdithError("PRECONDITION_FAILED", `job ${job.id} was cancelled before it started`, { area });
  }
  if (!isFinalJobState(job.state)) throw new JobWaitTimeout(area, job.id, job.state);
  throw jobFailure(
    area,
    job.error ?? { message: `job ${job.id} ended ${job.state} without a reply`, code: "UPSTREAM_ERROR" },
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
