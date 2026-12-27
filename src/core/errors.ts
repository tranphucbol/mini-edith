/** Typed failures: the message is what the CLI prints, and the code is what a caller branches on. */

export const miniEdithErrorCodes = [
  "INVALID_ARGUMENT",
  "NOT_FOUND",
  "PRECONDITION_FAILED",
  "CONFIRMATION_REQUIRED",
  "UPSTREAM_ERROR",
  "BUSY",
  "CHATGPT_NOT_RUNNING",
  "GEMINI_NOT_RUNNING",
  "GEMINI_SIGNED_OUT",
  "GEMINI_NOT_GROUNDED",
  "GEMINI_MODEL_UNAVAILABLE",
  "PERPLEXITY_NOT_RUNNING",
  "PERPLEXITY_SIGNED_OUT",
  "PERPLEXITY_NOT_GROUNDED",
  "PERPLEXITY_MODEL_UNAVAILABLE",
  "PERPLEXITY_LIMIT_REACHED",
] as const;

export type MiniEdithErrorCode = (typeof miniEdithErrorCodes)[number];

export function isMiniEdithErrorCode(value: unknown): value is MiniEdithErrorCode {
  return (miniEdithErrorCodes as readonly unknown[]).includes(value);
}

export interface MiniEdithErrorDetails {
  /** The mini-edith area the failure belongs to, such as `chatgpt`. */
  readonly area?: string;
  /** The upstream HTTP status, for `UPSTREAM_ERROR`, so a caller tells a 403 from a 504 without reading the message. */
  readonly upstreamStatus?: number;
  readonly cause?: unknown;
}

export class MiniEdithError extends Error {
  readonly code: MiniEdithErrorCode;
  declare readonly area?: string;
  declare readonly upstreamStatus?: number;

  constructor(code: MiniEdithErrorCode, message: string, details: MiniEdithErrorDetails = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = "MiniEdithError";
    this.code = code;
    if (details.area !== undefined) this.area = details.area;
    if (details.upstreamStatus !== undefined) this.upstreamStatus = details.upstreamStatus;
  }
}

/** Refuses a write that was not explicitly confirmed, with the caller's exact message. */
export function requireConfirmation(confirmed: unknown, message: string, area?: string): void {
  if (confirmed !== true) throw new MiniEdithError("CONFIRMATION_REQUIRED", message, { area });
}
