import type { MiniEdithErrorCode } from "@/core/errors.ts";
import { isMiniEdithErrorCode } from "@/core/errors.ts";
import { sessionNamePattern } from "./session-store.ts";

/**
 * The newline-delimited JSON the Gemini and Perplexity daemons speak on their sockets, and the parts of a
 * request that mean the same to both. Each area keeps its own request kinds and protocol version.
 */

/** At most this many files ride along with one prompt. */
export const maxFiles = 10;
/** Each attached file's decoded size limit. */
export const maxFileBytes = 20 * 1024 * 1024;
/** The decoded size limit of every file in one prompt together, which bounds one socket frame. */
export const maxTotalFileBytes = 50 * 1024 * 1024;

export const defaultSessionName = "default";

/** One attached file as it crosses the socket: the bytes travel base64-encoded inside the frame. */
export interface FilePayload {
  name: string;
  mimeType?: string;
  /** The file's bytes, base64-encoded. */
  data: string;
}

/** One file to attach, with its bytes already decoded. */
export interface AssistantUpload {
  name: string;
  mimeType?: string;
  buffer: Buffer;
}

export interface ErrorReply {
  kind: "error";
  message: string;
  /** The typed failure the client rethrows; absent means an upstream failure. */
  code?: MiniEdithErrorCode;
}

export function encodeFrame(message: object): string {
  return `${JSON.stringify(message)}\n`;
}

export function decodeFrames(buffer: string): { frames: unknown[]; rest: string } {
  const frames: unknown[] = [];
  let rest = buffer;
  for (let newline = rest.indexOf("\n"); newline !== -1; newline = rest.indexOf("\n")) {
    const line = rest.slice(0, newline).trim();
    rest = rest.slice(newline + 1);
    if (line === "") continue;
    frames.push(JSON.parse(line));
  }
  return { frames, rest };
}

/** Reads an error reply's code back into a typed one, defaulting to an upstream failure. */
export function errorReplyCode(reply: ErrorReply): MiniEdithErrorCode {
  return reply.code !== undefined && isMiniEdithErrorCode(reply.code) ? reply.code : "UPSTREAM_ERROR";
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function parseNamedSession(value: unknown, title: string): string {
  if (value === undefined) return defaultSessionName;
  if (typeof value === "string" && sessionNamePattern.test(value)) return value;
  throw new Error(
    `Invalid ${title} session name: ${JSON.stringify(value)}. Use 1-64 characters of a-z, 0-9, ".", "_", or "-", starting with a letter or digit.`,
  );
}

/** Decoded byte length of a base64 string, without decoding it. */
export function base64Bytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.floor((data.length * 3) / 4) - padding;
}

export function parseFiles(value: unknown): FilePayload[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("files must be an array");
  if (value.length > maxFiles) throw new Error(`At most ${maxFiles} files can be attached to one prompt`);
  let total = 0;
  return value.map((entry: unknown) => {
    const file = asRecord(entry);
    if (!file || typeof file.name !== "string" || typeof file.data !== "string") {
      throw new Error("Each file needs a name and base64 data");
    }
    if (file.name.trim() === "" || /[/\\]/.test(file.name)) {
      throw new Error(`Invalid file name: ${JSON.stringify(file.name)}`);
    }
    if (file.mimeType !== undefined && typeof file.mimeType !== "string") {
      throw new Error(`Invalid MIME type for ${file.name}`);
    }
    const bytes = base64Bytes(file.data);
    if (bytes === 0) throw new Error(`File ${file.name} is empty`);
    if (bytes > maxFileBytes) {
      throw new Error(`File ${file.name} is larger than ${maxFileBytes / 1024 / 1024} MB`);
    }
    total += bytes;
    if (total > maxTotalFileBytes) {
      throw new Error(`Attached files are larger than ${maxTotalFileBytes / 1024 / 1024} MB together`);
    }
    return {
      name: file.name,
      ...(file.mimeType === undefined ? {} : { mimeType: file.mimeType }),
      data: file.data,
    };
  });
}

export function decodeUploads(files: readonly FilePayload[]): AssistantUpload[] {
  return files.map((file) => ({
    name: file.name,
    ...(file.mimeType === undefined ? {} : { mimeType: file.mimeType }),
    buffer: Buffer.from(file.data, "base64"),
  }));
}

/** The fields a prompt carries for every assistant that answers in conversations. */
export interface PromptFields {
  prompt: string;
  model?: string;
  files: readonly FilePayload[];
  /** Fail the prompt when its answer names no source. */
  search: boolean;
  /** `true` continues the session's conversation; a string continues that conversation. */
  follow?: true | string;
  session?: string;
  fresh?: true;
  timeoutMs?: number;
}

export function parsePromptFields(
  request: Record<string, unknown>,
  parse: {
    model: (value: unknown) => string | undefined;
    conversation: (value: unknown) => string;
    session: (value: unknown) => string;
  },
): PromptFields {
  if (typeof request.prompt !== "string" || request.prompt.trim() === "") {
    throw new Error("prompt must be a non-empty string");
  }
  const follow = parseFollow(request.follow, parse.conversation);
  if (request.fresh !== undefined && request.fresh !== true) throw new Error("fresh must be true");
  if (request.fresh === true && follow !== undefined) {
    throw new Error("--new and --continue cannot be combined");
  }
  const timeoutMs = request.timeoutMs;
  if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1)) {
    throw new Error("timeoutMs must be a positive integer");
  }
  const model = parse.model(request.model);
  return {
    prompt: request.prompt,
    ...(model === undefined ? {} : { model }),
    files: parseFiles(request.files),
    search: request.search === true,
    ...(follow === undefined ? {} : { follow }),
    ...(request.session === undefined ? {} : { session: parse.session(request.session) }),
    ...(request.fresh === true ? { fresh: true as const } : {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

function parseFollow(value: unknown, conversation: (value: unknown) => string): true | string | undefined {
  if (value === undefined || value === true) return value;
  if (typeof value === "string") return conversation(value);
  throw new Error("follow must be true or a conversation id");
}
