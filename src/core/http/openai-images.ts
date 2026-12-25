/**
 * The browserless door to the images ChatGPT shows from a web search; see
 * docs/decisions/023_chatgpt_answer_images.md.
 *
 * ChatGPT serves each search image from its own image proxy, `https://images.openai.com/static-rsc-<n>/...`,
 * as a public URL that needs no cookie or token. This transport fetches exactly those URLs: one origin, one
 * path prefix, `GET` only, no credential, no redirect, an image content type, and a byte cap.
 */

import { measureAction, type Logger } from "@/core/debug.ts";
import { MiniEdithError } from "@/core/errors.ts";
import { fingerprintHeaders } from "./fingerprint.ts";

export const OPENAI_IMAGES_ORIGIN = "https://images.openai.com";
export const openAiImagePathPrefix = "/static-rsc-";
/** Measured search images were 50-400 KB; the cap only stops a runaway response. */
export const maxOpenAiImageBytes = 32 * 1024 * 1024;
const defaultTimeoutMs = 30_000;

export type ImageFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface OpenAiImage {
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export interface OpenAiImageOptions {
  readonly fetch?: ImageFetch;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly logger?: Logger;
}

/** Returns the URL when it names a ChatGPT search image, or throws before anything is sent. */
export function openAiImageUrl(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw refused();
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== OPENAI_IMAGES_ORIGIN ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== "" ||
    !parsed.pathname.startsWith(openAiImagePathPrefix) ||
    parsed.hash !== ""
  ) {
    throw refused();
  }
  return parsed;
}

/** Downloads one search image, refusing a redirect, a non-image body, and anything over the cap. */
export async function downloadOpenAiImage(url: string, options: OpenAiImageOptions = {}): Promise<OpenAiImage> {
  const target = openAiImageUrl(url);
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  const maxBytes = options.maxBytes ?? maxOpenAiImageBytes;
  return measureAction(`chatgpt.image GET ${target.pathname.split("/", 2).join("/")}`, options.logger, async () => {
    let response: Response;
    try {
      const init: RequestInit = {
        method: "GET",
        redirect: "manual",
        credentials: "omit",
        headers: { ...fingerprintHeaders(), Accept: "image/*" },
        signal: AbortSignal.timeout(timeoutMs),
      };
      response = await (options.fetch ? options.fetch(target.href, init) : fetch(target.href, init));
    } catch (error) {
      const timedOut = (error as { name?: unknown }).name === "TimeoutError";
      throw new MiniEdithError(
        "UPSTREAM_ERROR",
        timedOut
          ? `The image request timed out after ${timeoutMs / 1000} s.`
          : "The image request failed before receiving a response.",
      );
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new MiniEdithError("UPSTREAM_ERROR", "Image redirects are not allowed.", {
        upstreamStatus: response.status,
      });
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new MiniEdithError("UPSTREAM_ERROR", `The image request failed (HTTP ${response.status}).`, {
        upstreamStatus: response.status,
      });
    }
    const mimeType = (response.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
    if (!mimeType.startsWith("image/")) {
      await response.body?.cancel();
      throw new MiniEdithError(
        "UPSTREAM_ERROR",
        `The image request returned ${mimeType || "no content type"}, not an image.`,
      );
    }
    const declared = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel();
      throw tooLarge(maxBytes);
    }
    return { mimeType, bytes: await readCapped(response, maxBytes) };
  });
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw tooLarge(maxBytes);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function refused(): MiniEdithError {
  return new MiniEdithError(
    "INVALID_ARGUMENT",
    `Refused an image URL outside ${OPENAI_IMAGES_ORIGIN}${openAiImagePathPrefix}.`,
  );
}

function tooLarge(maxBytes: number): MiniEdithError {
  return new MiniEdithError("UPSTREAM_ERROR", `The image is larger than ${maxBytes / 1024 / 1024} MB.`);
}
