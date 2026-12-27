import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "@/core/debug.ts";
import { MiniEdithError, isMiniEdithErrorCode, type MiniEdithErrorCode } from "@/core/errors.ts";

/**
 * Prompt jobs: a ChatGPT, Gemini, or Perplexity turn the daemon holds, submitted at once and read back later; see
 * docs/decisions/021_assistant_prompt_jobs.md.
 *
 * The daemon that runs the turn owns the job, so no caller's socket stays open for the length of a turn,
 * and a caller that goes away can still read its answer. Records are written owner-only under the data
 * root, one file per job, because they hold prompts and answers; nothing here logs them.
 */

export type JobState = "queued" | "running" | "done" | "failed" | "cancelled" | "lost";
export const jobAreas = ["chatgpt", "gemini", "perplexity"] as const;
export type JobArea = (typeof jobAreas)[number];
/** The product name each area is called by in a message. */
export const areaTitles = { chatgpt: "ChatGPT", gemini: "Gemini", perplexity: "Perplexity" } as const satisfies Record<
  JobArea,
  string
>;
export type JobKind = "prompt" | "image";

/** The states a job never leaves. */
export const finalJobStates: ReadonlySet<JobState> = new Set(["done", "failed", "cancelled", "lost"]);

export function isFinalJobState(state: JobState): boolean {
  return finalJobStates.has(state);
}

/** `j_` and 16 hex digits: unguessable enough that an id is not worth probing, short enough to type. */
export const jobIdPattern = /^j_[0-9a-f]{16}$/;

export const jobFileMode = 0o600;
export const jobDirectoryMode = 0o700;
/** Retention: the newest this many jobs, and none finished longer ago than `maxJobAgeMs`. */
export const maxJobRecords = 100;
export const maxJobAgeMs = 7 * 24 * 60 * 60 * 1000;
/** How many jobs `jobs` lists at most. */
export const maxJobListLimit = 100;

export const lostJobMessage = "the daemon stopped before this turn finished";

/** For an error after which nobody can tell whether the turn's prompt left the browser. */
export function maybeSentWarning(area: JobArea): string {
  return `The prompt may have been sent; look for it with \`mini-edith ${area} list\` before sending it again.`;
}

export interface JobError {
  message: string;
  code: MiniEdithErrorCode;
}

export interface JobRecord<Request = unknown, Reply = unknown> {
  id: string;
  area: JobArea;
  kind: JobKind;
  session?: string;
  state: JobState;
  submittedAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** The place in the queue while queued: 1 is next. */
  position?: number;
  /** The conversation the turn landed in, or continues, once known; kept on a `lost` job. */
  conversation?: string;
  /** The request as submitted, with each attached file reduced to its name. */
  request: Request;
  /** The reply the blocking prompt returns; also kept on a failed job whose answer arrived but was refused. */
  reply?: Reply;
  error?: JobError;
}

/** One row of `jobs`: the record without its request and reply. */
export type JobSummary = Omit<JobRecord, "request" | "reply">;

export function summarizeJob(record: JobRecord): JobSummary {
  const { request: _request, reply: _reply, ...summary } = record;
  return summary;
}

/** Reads a job id from a request, refusing anything that could not name one. */
export function parseJobId(value: unknown): string {
  if (typeof value === "string" && jobIdPattern.test(value)) return value;
  throw new Error(`Invalid job id: ${JSON.stringify(value)}. Expected j_ followed by 16 hex digits.`);
}

export function parseJobLimit(value: unknown): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= maxJobListLimit) return value;
  throw new Error(`limit must be an integer from 1 to ${maxJobListLimit}`);
}

export function jobNotFound(area: JobArea, id: string): MiniEdithError {
  return new MiniEdithError("NOT_FOUND", `No ${areaTitles[area]} job ${id}. List them with: mini-edith ${area} jobs`, {
    area,
  });
}

const partialReply = Symbol("partialReply");

/**
 * Marks a failure whose turn still produced an answer, such as an ungrounded Gemini answer when search
 * was required, so the failed job keeps that answer beside its error.
 */
export function withPartialReply<E>(error: E, reply: unknown): E {
  if (typeof error === "object" && error !== null) (error as Record<symbol, unknown>)[partialReply] = reply;
  return error;
}

function partialReplyOf(error: unknown): unknown {
  return typeof error === "object" && error !== null ? (error as Record<symbol, unknown>)[partialReply] : undefined;
}

function jobError(error: unknown): JobError {
  if (error instanceof MiniEdithError) return { message: error.message, code: error.code };
  return { message: error instanceof Error ? error.message : String(error), code: "UPSTREAM_ERROR" };
}

/** A stored failure back as the typed error the turn raised. */
export function jobFailure(area: JobArea, error: JobError | undefined): MiniEdithError {
  const code = error && isMiniEdithErrorCode(error.code) ? error.code : "UPSTREAM_ERROR";
  return new MiniEdithError(code, error?.message ?? "the job failed", { area });
}

export interface JobStoreOptions {
  directory: string;
  area: JobArea;
  logger?: Logger;
}

const unreadableMessages = {
  chatgpt: "chatgpt.jobs record could not be read",
  gemini: "gemini.jobs record could not be read",
  perplexity: "perplexity.jobs record could not be read",
} as const;

const unwritableMessages = {
  chatgpt: "chatgpt.jobs record could not be written",
  gemini: "gemini.jobs record could not be written",
  perplexity: "perplexity.jobs record could not be written",
} as const;

/**
 * One owner-only JSON file per job, `<directory>/<id>.json`, with any file the turn produced beside it as
 * `<id>.<ext>`. Only the daemon writes here, and it already holds its profile lock, so the store takes no
 * lock of its own; each write is still atomic.
 */
export class JobStore {
  constructor(private readonly options: JobStoreOptions) {}

  get directory(): string {
    return this.options.directory;
  }

  /** Every readable record; a corrupt or foreign file is skipped with a warning that names no content. */
  async load(): Promise<JobRecord[]> {
    let names: string[];
    try {
      names = await readdir(this.options.directory);
    } catch {
      return [];
    }
    const records: JobRecord[] = [];
    for (const name of names) {
      if (!name.endsWith(".json") || !jobIdPattern.test(name.slice(0, -5))) continue;
      try {
        const record = JSON.parse(await readFile(join(this.options.directory, name), "utf8")) as JobRecord;
        if (record.id !== name.slice(0, -5) || typeof record.state !== "string") {
          throw new Error("the file does not hold a job record");
        }
        records.push(record);
      } catch (error) {
        this.options.logger?.log({
          level: "warn",
          message: unreadableMessages[this.options.area],
          fields: { reason: error instanceof Error ? error.message : String(error) },
        });
      }
    }
    return records;
  }

  async write(record: JobRecord): Promise<void> {
    await this.writeFile(`${record.id}.json`, `${JSON.stringify(record, undefined, 2)}\n`);
  }

  /** Writes a file the turn produced, such as a generated image, and returns its path. */
  async writeArtifact(id: string, extension: string, bytes: Uint8Array): Promise<string> {
    const name = `${id}.${extension}`;
    await this.writeFile(name, bytes);
    return join(this.options.directory, name);
  }

  async readArtifact(path: string): Promise<Buffer> {
    if (!path.startsWith(`${this.options.directory}/`)) throw new Error("The job's file is outside its directory");
    return readFile(path);
  }

  async remove(id: string): Promise<void> {
    const names = await readdir(this.options.directory).catch(() => [] as string[]);
    await Promise.all(
      names
        .filter((name) => name.startsWith(`${id}.`))
        .map((name) => rm(join(this.options.directory, name), { force: true })),
    );
  }

  /** Logs a failed write once instead of losing the turn; the job stays right in memory. */
  async writeQuietly(record: JobRecord): Promise<void> {
    try {
      await this.write(record);
    } catch (error) {
      this.options.logger?.log({
        level: "warn",
        message: unwritableMessages[this.options.area],
        fields: { reason: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  private async writeFile(name: string, body: string | Uint8Array): Promise<void> {
    await mkdir(this.options.directory, { recursive: true, mode: jobDirectoryMode });
    await chmod(this.options.directory, jobDirectoryMode).catch(() => undefined);
    const path = join(this.options.directory, name);
    const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      const handle = await open(temporary, "wx", jobFileMode);
      try {
        await handle.writeFile(body);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

/** What the job runner needs of a store; `JobStore` on disk, or `memoryJobStore` for a daemon without one. */
export type JobRecordStore = Pick<
  JobStore,
  "load" | "write" | "writeQuietly" | "writeArtifact" | "readArtifact" | "remove"
>;

/** Keeps records and files for the daemon's lifetime only, for a daemon started without a jobs directory. */
export function memoryJobStore(): JobRecordStore {
  const artifacts = new Map<string, Buffer>();
  const write = async (): Promise<void> => undefined;
  return {
    load: async () => [],
    write,
    writeQuietly: write,
    async writeArtifact(id, extension, bytes) {
      const path = `memory:${id}.${extension}`;
      artifacts.set(path, Buffer.from(bytes));
      return path;
    },
    async readArtifact(path) {
      const bytes = artifacts.get(path);
      if (!bytes) throw new Error("The job's file is gone");
      return bytes;
    },
    async remove(id) {
      for (const path of [...artifacts.keys()]) if (path.startsWith(`memory:${id}.`)) artifacts.delete(path);
    },
  };
}

/** What a running turn may report before it finishes. */
export interface JobProgress {
  /** The conversation the turn continues or opened, kept even if the daemon stops before it finishes. */
  conversation(id: string | undefined): void;
}

export interface AssistantJobsOptions<Payload, Request, Reply> {
  area: JobArea;
  store: JobRecordStore;
  /** The daemon's turn queue, so jobs serialize with every other request that drives the composer. */
  enqueue: (task: () => Promise<void>) => Promise<void>;
  /** One turn: the reply the blocking prompt returns. */
  run: (payload: Payload, progress: JobProgress, id: string) => Promise<Reply>;
  /** The request as it is stored: file bytes reduced to names. */
  describe: (payload: Payload) => { kind: JobKind; session?: string; conversation?: string; request: Request };
  /** The conversation a reply names, recorded beside the job. */
  conversationOf?: (reply: Reply) => string | undefined;
  now?: () => Date;
  newId?: () => string;
}

interface Waiter {
  resolve: (record: JobRecord) => void;
}

/**
 * The daemon's jobs: submission, the queue positions, the turn, and the record.
 *
 * Held in memory and mirrored to the store, so a read never touches the disk; the store is read once at
 * start, when any job a previous daemon left unfinished becomes `lost`.
 */
export class AssistantJobs<Payload, Request = unknown, Reply = unknown> {
  private readonly records = new Map<string, JobRecord<Request, Reply>>();
  /** Queued and running ids, in submission order. */
  private readonly pending: string[] = [];
  /** The full payloads, file bytes included, held only until the turn takes them. */
  private readonly payloads = new Map<string, Payload>();
  private readonly waiters = new Map<string, Waiter[]>();
  private current: string | undefined;
  private closed = false;

  constructor(private readonly options: AssistantJobsOptions<Payload, Request, Reply>) {}

  /** Loads the records a previous daemon left, marks its unfinished ones `lost`, and prunes. */
  async start(): Promise<void> {
    const now = this.now();
    const loaded = ((await this.options.store.load()) as JobRecord<Request, Reply>[]).sort((left, right) =>
      left.submittedAt.localeCompare(right.submittedAt),
    );
    for (const record of loaded) {
      if (record.state === "queued" || record.state === "running") {
        const { position: _position, ...rest } = record;
        // A queued job never reached the browser.
        const warning = record.state === "running" ? `. ${maybeSentWarning(this.options.area)}` : "";
        const lost: JobRecord<Request, Reply> = {
          ...rest,
          state: "lost",
          finishedAt: now,
          error: { message: `${lostJobMessage}${warning}`, code: "UPSTREAM_ERROR" },
        };
        this.records.set(lost.id, lost);
        await this.options.store.writeQuietly(lost);
      } else {
        this.records.set(record.id, record);
      }
    }
    await this.prune();
  }

  /** Writes the job `queued` and replies at once; the turn runs when the queue reaches it. */
  async submit(payload: Payload): Promise<JobSummary> {
    const described = this.options.describe(payload);
    const record: JobRecord<Request, Reply> = {
      id: this.options.newId?.() ?? `j_${randomBytes(8).toString("hex")}`,
      area: this.options.area,
      kind: described.kind,
      ...(described.session === undefined ? {} : { session: described.session }),
      state: "queued",
      submittedAt: this.now(),
      ...(described.conversation === undefined ? {} : { conversation: described.conversation }),
      request: described.request,
    };
    await this.options.store.write(record);
    this.records.set(record.id, record);
    this.payloads.set(record.id, payload);
    this.pending.push(record.id);
    const summary = this.summary(record);
    void this.options.enqueue(() => this.runJob(record.id));
    return summary;
  }

  /** The job, or `NOT_FOUND` for one that does not exist. */
  get(id: string): JobRecord<Request, Reply> {
    const record = this.records.get(id);
    if (!record) throw jobNotFound(this.options.area, id);
    return this.withPosition(record);
  }

  /** The jobs, newest first. */
  list(limit: number): JobSummary[] {
    return this.newestFirst()
      .slice(0, limit)
      .map((record) => this.summary(record));
  }

  /** Cancels a queued job; one already typing or answering in the browser cannot be taken back. */
  async cancel(id: string): Promise<JobRecord<Request, Reply>> {
    const record = this.get(id);
    if (record.state !== "queued") {
      throw new MiniEdithError(
        "PRECONDITION_FAILED",
        `Job ${id} is ${record.state}; only a queued job can be cancelled`,
        {
          area: this.options.area,
        },
      );
    }
    return this.finish(id, { state: "cancelled" });
  }

  /** Cancels every queued job, for a stop that will not wait for them. */
  async cancelQueued(): Promise<void> {
    for (const id of [...this.pending]) {
      if (this.records.get(id)?.state === "queued") await this.finish(id, { state: "cancelled" });
    }
  }

  /** Resolves with the job once it reaches a final state, for the blocking `prompt` and `image` kinds. */
  settled(id: string): Promise<JobRecord<Request, Reply>> {
    const record = this.records.get(id);
    if (record && isFinalJobState(record.state)) return Promise.resolve(record);
    return new Promise((resolve) => {
      const waiters = this.waiters.get(id) ?? [];
      waiters.push({ resolve: resolve as (record: JobRecord) => void });
      this.waiters.set(id, waiters);
    });
  }

  /** The running job's id, if a turn is in the browser now. */
  running(): string | undefined {
    return this.current;
  }

  queued(): number {
    return this.pending.filter((id) => this.records.get(id)?.state === "queued").length;
  }

  /** Stops writing: a turn still unwinding after the daemon closed stays `running` on disk and reads `lost` later. */
  close(): void {
    this.closed = true;
  }

  private async runJob(id: string): Promise<void> {
    const record = this.records.get(id);
    const payload = this.payloads.get(id);
    if (!record || record.state !== "queued" || payload === undefined || this.closed) return;
    this.current = id;
    const running: JobRecord<Request, Reply> = { ...record, state: "running", startedAt: this.now() };
    this.records.set(id, running);
    await this.options.store.writeQuietly(running);
    const progress: JobProgress = {
      conversation: (conversation) => {
        const latest = this.records.get(id);
        if (!latest || conversation === undefined || latest.conversation === conversation || this.closed) return;
        const updated = { ...latest, conversation };
        this.records.set(id, updated);
        void this.options.store.writeQuietly(updated);
      },
    };
    try {
      const reply = await this.options.run(payload, progress, id);
      this.payloads.delete(id);
      const conversation = this.options.conversationOf?.(reply);
      await this.finish(id, { state: "done", reply, ...(conversation ? { conversation } : {}) });
    } catch (error) {
      this.payloads.delete(id);
      const reply = partialReplyOf(error) as Reply | undefined;
      const conversation = reply === undefined ? undefined : this.options.conversationOf?.(reply);
      await this.finish(id, {
        state: "failed",
        error: jobError(error),
        ...(reply === undefined ? {} : { reply }),
        ...(conversation ? { conversation } : {}),
      });
    } finally {
      if (this.current === id) this.current = undefined;
    }
  }

  private async finish(
    id: string,
    change: Pick<JobRecord<Request, Reply>, "state"> & Partial<JobRecord<Request, Reply>>,
  ): Promise<JobRecord<Request, Reply>> {
    const index = this.pending.indexOf(id);
    if (index !== -1) this.pending.splice(index, 1);
    this.payloads.delete(id);
    const record = this.records.get(id);
    if (!record) throw jobNotFound(this.options.area, id);
    const { position: _position, ...rest } = record;
    const finished: JobRecord<Request, Reply> = { ...rest, ...change, finishedAt: this.now() };
    if (this.closed) return finished;
    this.records.set(id, finished);
    await this.options.store.writeQuietly(finished);
    for (const waiter of this.waiters.get(id) ?? []) waiter.resolve(finished);
    this.waiters.delete(id);
    await this.prune();
    return finished;
  }

  /** Newest first; records sit in submission order, so two submitted in one millisecond keep theirs. */
  private newestFirst(): JobRecord<Request, Reply>[] {
    return [...this.records.values()]
      .reverse()
      .sort((left, right) => right.submittedAt.localeCompare(left.submittedAt));
  }

  /** Keeps the newest `maxJobRecords` and none finished more than `maxJobAgeMs` ago; never an unfinished one. */
  private async prune(): Promise<void> {
    const cutoff = Date.parse(this.now()) - maxJobAgeMs;
    const newest = this.newestFirst();
    const expired = newest.filter(
      (record, index) =>
        isFinalJobState(record.state) &&
        (index >= maxJobRecords || Date.parse(record.finishedAt ?? record.submittedAt) < cutoff),
    );
    for (const record of expired) {
      this.records.delete(record.id);
      await this.options.store.remove(record.id).catch(() => undefined);
    }
  }

  private withPosition(record: JobRecord<Request, Reply>): JobRecord<Request, Reply> {
    if (record.state !== "queued") return record;
    return { ...record, position: this.pending.indexOf(record.id) + 1 };
  }

  private summary(record: JobRecord<Request, Reply>): JobSummary {
    return summarizeJob(this.withPosition(record));
  }

  private now(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }
}
