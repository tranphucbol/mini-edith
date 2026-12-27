import { asRecord, parseNamedSession, parsePromptFields, type PromptFields } from "./frames.ts";
import { areaTitles, parseJobId, parseJobLimit, type JobArea } from "./jobs.ts";

/** The requests every assistant's daemon takes. Each area adds its own kinds without fields, such as `usage`. */

/** `search` requires an answer that names a source; neither assistant has a control that forces a search. */
export interface PromptRequest extends PromptFields {
  kind: "prompt";
  version: number;
}

export interface StatusRequest {
  kind: "status";
  version: number;
}

export interface StopRequest {
  kind: "stop";
  version: number;
  /**
   * Stops even while a turn runs. The one field a version-exempt frame carries: a daemon that does not
   * know it stops anyway, which is what it asks for, and its absence is the safe reading.
   */
  force?: true;
}

export interface PlainRequest<Kind extends string> {
  kind: Kind;
  version: number;
}

export interface ListRequest {
  kind: "list";
  version: number;
  limit: number;
}

export interface ReadRequest {
  kind: "read";
  version: number;
  conversation: string;
}

/** Queues one prompt as a job and replies at once with its id; see docs/decisions/021_assistant_prompt_jobs.md. */
export interface SubmitRequest {
  kind: "submit";
  version: number;
  job: PromptRequest;
}

/** Reads one job, or cancels it while it still waits. */
export interface JobRequest {
  kind: "job" | "cancel";
  version: number;
  id: string;
}

export interface JobsRequest {
  kind: "jobs";
  version: number;
  limit: number;
}

export type AssistantRequest<Kind extends string> =
  | PromptRequest
  | StatusRequest
  | StopRequest
  | PlainRequest<Kind>
  | ListRequest
  | ReadRequest
  | SubmitRequest
  | JobRequest
  | JobsRequest;

/** A prompt as its job stores it: each file reduced to its name. */
export type StoredPromptRequest = Omit<PromptRequest, "kind" | "version" | "files"> & { files: string[] };

/** Control kinds answered whatever version the caller speaks, so a stale daemon can still be stopped. */
const versionExemptKinds = new Set(["status", "stop"]);

export interface RequestFormat<Kind extends string> {
  area: JobArea;
  version: number;
  /** The area's kinds that carry no fields. */
  plain: readonly Kind[];
  model: (value: unknown) => string | undefined;
  conversation: (value: unknown) => string;
}

export function parseAssistantRequest<Kind extends string>(
  frame: unknown,
  format: RequestFormat<Kind>,
): AssistantRequest<Kind> {
  const { area, version } = format;
  const title = areaTitles[area];
  const request = asRecord(frame);
  if (!request || typeof request.kind !== "string") throw new Error(`Malformed ${title} request`);
  if (!versionExemptKinds.has(request.kind) && request.version !== version) {
    throw new Error(
      `The running ${title} daemon speaks protocol ${version} but this mini-edith speaks ${String(request.version)}. Restart it: mini-edith ${area} stop && mini-edith ${area} serve`,
    );
  }
  const plain = format.plain.find((kind) => kind === request.kind);
  if (plain !== undefined) return { kind: plain, version };
  switch (request.kind) {
    case "stop":
      return request.force === true ? { kind: "stop", version, force: true } : { kind: "stop", version };
    case "status":
      return { kind: "status", version };
    case "list": {
      const limit = request.limit;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new Error("limit must be an integer from 1 to 100");
      }
      return { kind: "list", version, limit };
    }
    case "read":
      return { kind: "read", version, conversation: format.conversation(request.conversation) };
    case "submit": {
      const job = asRecord(request.job);
      if (!job || job.kind !== "prompt") throw new Error("submit requires a prompt job");
      return { kind: "submit", version, job: parsePrompt(job, format) };
    }
    case "job":
    case "cancel":
      return { kind: request.kind, version, id: parseJobId(request.id) };
    case "jobs":
      return { kind: "jobs", version, limit: parseJobLimit(request.limit) };
    case "prompt":
      return parsePrompt(request, format);
    default:
      throw new Error(`Unknown ${title} request kind: ${request.kind}`);
  }
}

function parsePrompt(request: Record<string, unknown>, format: RequestFormat<string>): PromptRequest {
  return {
    kind: "prompt",
    version: format.version,
    ...parsePromptFields(request, {
      model: format.model,
      conversation: format.conversation,
      session: (value) => parseNamedSession(value, areaTitles[format.area]),
    }),
  };
}
