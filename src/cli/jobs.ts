import {
  isFinalJobState,
  parseJobId,
  type JobArea,
  type JobRecord,
  type JobSummary,
} from "@/services/assistant/jobs.ts";
import { JobWaitTimeout } from "@/services/assistant/wait.ts";
import { integerOption, type ParsedArgs } from "./args.ts";
import { handled, output, type CommandOutcome, type ToolContext } from "./types.ts";

/**
 * What `prompt --async`, `job`, `jobs`, and `cancel` share between the ChatGPT, Gemini, and Perplexity adapters.
 * See docs/decisions/021_assistant_prompt_jobs.md.
 */

/** The exit code of a wait that ran out while the job keeps running. */
export const jobWaitTimeoutExitCode = 3;
export const defaultJobWaitSeconds = 300;
export const maxJobWaitSeconds = 3_600;
export const defaultJobListLimit = 20;
/** Added to a blocking prompt's own turn budget: the daemon's read-back and verification after the turn. */
export const blockingWaitGraceMs = 60_000;

export function asyncFlag(args: ParsedArgs, label: string): boolean {
  const value = args.options.async;
  if (value !== undefined && value !== true) throw new Error(`${label} --async accepts no value`);
  return value === true;
}

export function jobIdArgument(args: ParsedArgs, label: string): string {
  const [id, ...extra] = args.positionals;
  if (id === undefined) throw new Error(`${label} requires a job id`);
  if (extra.length > 0) throw new Error(`${label} accepts one job id`);
  return parseJobId(id);
}

export function waitSeconds(args: ParsedArgs): number {
  return integerOption(args, "timeout", defaultJobWaitSeconds, maxJobWaitSeconds);
}

/** What `prompt --async` prints: the id to read the job back with. */
export function submittedOutcome(area: JobArea, args: ParsedArgs, job: JobSummary): CommandOutcome {
  if (args.output === "json") return output({ job: job.id, state: job.state, position: job.position ?? "" });
  const place = job.position === undefined ? "" : ` (position ${job.position})`;
  return output(`Job ${job.id} ${job.state}${place}. Read it with: mini-edith ${area} job ${job.id} --wait`);
}

/** What `job` prints for a job that has not finished. */
export function pendingOutcome(args: ParsedArgs, job: JobRecord, now = Date.now()): CommandOutcome {
  if (args.output === "json") {
    const { id, ...row } = jobRow(job, now);
    return output({ job: id, ...row });
  }
  const place = job.position === undefined ? "" : ` (position ${job.position})`;
  const conversation = job.conversation ? `, conversation ${job.conversation}` : "";
  return output(`Job ${job.id} is ${job.state}${place}${conversation}, ${elapsedSeconds(job, now)}s so far.`);
}

/** Reports a wait that ran out on standard error and exits 3, leaving the job running. */
export function waitTimedOut(context: ToolContext, error: unknown): CommandOutcome {
  if (!(error instanceof JobWaitTimeout)) throw error;
  context.writeError(error.message);
  context.setExitCode(jobWaitTimeoutExitCode);
  return handled;
}

export function jobRow(job: JobSummary, now = Date.now()): Record<string, string | number> {
  return {
    id: job.id,
    kind: job.kind,
    session: job.session ?? "",
    state: job.state,
    position: job.position ?? "",
    conversation: job.conversation ?? "",
    submitted: job.submittedAt,
    started: job.startedAt ?? "",
    finished: job.finishedAt ?? "",
    elapsed: elapsedSeconds(job, now),
    error: job.error?.message ?? "",
  };
}

/** Seconds since the job started, or was submitted while queued, up to when it finished. */
export function elapsedSeconds(job: JobSummary, now = Date.now()): number {
  const from = Date.parse(job.startedAt ?? job.submittedAt);
  const to = job.finishedAt && isFinalJobState(job.state) ? Date.parse(job.finishedAt) : now;
  return Math.max(0, Math.round((to - from) / 1_000));
}

export const jobListColumns = ["id", "kind", "session", "state", "submitted", "elapsed"];
