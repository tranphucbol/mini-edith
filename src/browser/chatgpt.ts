import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  chromium,
  type BrowserContext,
  type CDPSession,
  type Locator,
  type Page,
  type Request,
  type Response,
} from "playwright";
import type { BrowserLaunch, Config } from "@/core/config.ts";
import { chatgptLogName } from "@/core/data-root.ts";
import type { ChatGptFilePayload } from "@/services/chatgpt/protocol.ts";
import { measureAction, type LogFields, type Logger } from "@/core/debug.ts";
import { MiniEdithError } from "@/core/errors.ts";
import { passCheckInPlainBrowser, type ClearanceOptions, type ClearanceOutcome } from "./chatgpt-clearance.ts";
import {
  chatgptImportTarget,
  replaceImportedCookies,
  sessionCookieNames,
  type ImportedCookie,
} from "@/core/session/chromium-profile.ts";
import {
  createDirectoryLock,
  profileLockDirectory,
  type DirectoryLock,
  type LockHandle,
  type LockOwner,
} from "@/core/session/lock.ts";

/**
 * Owns the one headed Chromium profile that talks to ChatGPT, and nothing else.
 *
 * This is deliberately not a `BrowserClient` origin strategy. ChatGPT is reached by driving its web app,
 * not by an allowlisted GET through a transport: the answer arrives as a streamed POST response that only
 * the page's own anti-automation tokens can obtain. Decision 011 records why headless is not an option
 * and why the profile is a sibling of the shared one rather than the same directory.
 */

/** The conversation endpoint. Matched on pathname, so `/prepare` and `/init` never satisfy a turn. */
const conversationPath = "/backend-api/f/conversation";
const chatgptOrigin = "https://chatgpt.com";

/**
 * The account session cookie, matched as a prefix.
 *
 * Measured as the one cookie that separates a signed-in profile from an anonymous one: a logged-out
 * profile still carries `__Host-next-auth.csrf-token` and `oai-did`. The prefix is required because the
 * token exceeds the 4 KB cookie limit and is stored chunked as `...session-token.0` and `.1`; an exact
 * match reports every signed-in profile as anonymous. It is imported from `core/session` rather than
 * spelled here, so the import — which looks for the same cookie in another browser's jar — cannot drift
 * to a different spelling.
 */
/** How often the sign-in wait re-reads the cookie jar while a human works through the flow. */
const signInPollMs = 1_000;

/** ChatGPT settles its app shell well after `load`, and the composer must accept the prompt. */
const composerTimeoutMs = 30_000;
/** A thinking model was measured streaming for 28s; research-grade turns run longer. */
export const defaultTurnTimeoutMs = 300_000;
/** How long a sign-in may sit unattended before `serve` gives up waiting for a human. */
export const defaultSignInTimeoutMs = 600_000;

/**
 * How often the library endpoint is asked whether a generated image has landed.
 *
 * Two seconds against a measured 39-second submit-to-ready time is about twenty requests, and the item
 * was measured absent until already `state: "ready"` — there is no intermediate state to observe, so a
 * tighter interval would buy nothing but requests.
 */
const imagePollMs = 2_000;

/**
 * Reaching a window that is not there names the restart, because signing in cannot fix it.
 *
 * The bare fact alone would leave a reader with nothing to do about it, or with the sign-in that
 * `status` suggests for a signed-out profile. Carrying the remedy in the error is what keeps those two
 * surfaces from disagreeing.
 */
const noBrowserMessage =
  "The ChatGPT browser is not started. Restart the session: mini-edith chatgpt stop && mini-edith chatgpt serve";

/**
 * Hides the window by minimizing it through CDP, rather than by running headless.
 *
 * Measured on the fully authenticated profile: a headless launch is answered with a Cloudflare 403,
 * because the browser reports `HeadlessChrome` in its user agent and `navigator.webdriver` true. The
 * only way to make headless pass is to spoof the user agent and suppress the automation flag, which is
 * active evasion; minimizing keeps a genuine headed browser and disguises nothing.
 *
 * `--window-position` was measured not to work: Chrome restores window placement from the persistent
 * profile's saved session, so the flag is overridden and the window opens at 0,25. Moving it by CDP is
 * also insufficient, because macOS clamps a window back on screen (-32000 became -1242, leaving a
 * visible sliver). Minimizing is the only placement macOS honours outright. A minimized window still
 * reports `document.hasFocus()` true and `visibilityState` visible, so nothing throttles and the
 * `openai-sentinel-proof-token` fingerprint, which embeds focus state, is still satisfied.
 */
const minimizedWindow = { windowState: "minimized" } as const;
const normalWindow = { windowState: "normal" } as const;

/**
 * Said instead of "not signed in" when Cloudflare is what stands between the profile and ChatGPT.
 *
 * Re-importing or signing in again cannot clear a challenge, so sending a reader after either would
 * waste their time. By the time this is said, mini-edith has already opened ChatGPT once in a plain browser window on
 * its profile (decision 018) and the check did not pass there either, so what is left is a human.
 */
export const cloudflareChallengeMessage =
  'ChatGPT is behind a Cloudflare check ("Just a moment...") that did not pass in the browser window ' +
  "mini-edith opened for it. Rerun the command and complete the check in that window if it asks for a click. " +
  "Signing in or importing again will not clear it.";

/**
 * Whether a page is Cloudflare's interstitial rather than ChatGPT.
 *
 * Two signals, because each is missing at some point of the challenge: the retry URL carries
 * `__cf_chl_` until the challenge script rewrites history, and the title reads "Just a moment..." for
 * as long as the interstitial is rendered.
 */
export function isCloudflareChallenge(url: string, title: string): boolean {
  return url.includes("__cf_chl_") || title.trim().toLowerCase().startsWith("just a moment");
}

/** The terminator ChatGPT writes as the last event of a complete conversation stream. */
const streamDoneMarker = "data: [DONE]";

/**
 * Collects the conversation POST's body over CDP as it arrives, rather than asking for it afterwards.
 *
 * Measured on Oct 5 2026: the page now reads the stream to its `data: [DONE]` and then aborts the fetch
 * (`net::ERR_ABORTED`, canceled) to carry on over a websocket (`resume_with_websockets`). Chrome drops
 * the body of a canceled request, so `response.text()` fails with "No data found for resource" even
 * though every byte arrived. `Network.streamResourceContent` hands over what is buffered so far and
 * every later chunk, which survives the cancel.
 *
 * The body resolves once the request finishes or fails. A failure whose body never reached the
 * terminator is a stream that was really cut short, and throws rather than returning half an answer.
 * `undefined` means the tap never saw the request, and the caller falls back to `response.text()`.
 */
export interface TurnStreamTap {
  body(): Promise<string | undefined>;
  detach(): Promise<void>;
}

export async function tapTurnStream(cdp: CDPSession, timeoutMs: number): Promise<TurnStreamTap> {
  let requestId: string | undefined;
  let streaming = false;
  let buffered = "";
  const pending: string[] = [];
  let finish: ((value: string | undefined) => void) | undefined;
  let fail: ((error: Error) => void) | undefined;
  const settled = new Promise<string | undefined>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  // Unobserved until `body()` is awaited; without this a tap that is only detached logs a rejection.
  settled.catch(() => undefined);
  let ended: { failed?: string } | undefined;

  const decode = (data: string): string => Buffer.from(data, "base64").toString("utf8");
  const complete = (): void => {
    if (!ended || streaming) return;
    const body = buffered + pending.join("");
    if (ended.failed !== undefined && !body.includes(streamDoneMarker)) {
      fail?.(new Error(`ChatGPT's answer stream ended before it finished (${ended.failed}).`));
      return;
    }
    finish?.(body);
  };

  cdp.on("Network.requestWillBeSent", (event) => {
    if (requestId !== undefined || event.request.method !== "POST") return;
    try {
      if (new URL(event.request.url).pathname === conversationPath) requestId = event.requestId;
    } catch {
      // An unparseable URL is not the conversation endpoint.
    }
  });
  cdp.on("Network.responseReceived", (event) => {
    if (event.requestId !== requestId) return;
    streaming = true;
    cdp
      .send("Network.streamResourceContent", { requestId: event.requestId })
      .then(({ bufferedData }) => {
        buffered = decode(bufferedData);
      })
      .then(
        () => {
          streaming = false;
          complete();
        },
        () => {
          // Without streaming there is no body to offer; the caller's `response.text()` is the fallback.
          streaming = false;
          requestId = undefined;
          finish?.(undefined);
        },
      );
  });
  cdp.on("Network.dataReceived", (event) => {
    if (event.requestId === requestId && event.data) pending.push(decode(event.data));
  });
  cdp.on("Network.loadingFinished", (event) => {
    if (event.requestId !== requestId) return;
    ended = {};
    complete();
  });
  cdp.on("Network.loadingFailed", (event) => {
    if (event.requestId !== requestId) return;
    ended = { failed: event.errorText };
    complete();
  });
  await cdp.send("Network.enable");

  return {
    body: () => {
      if (requestId === undefined && !streaming) return Promise.resolve(undefined);
      const timer = setTimeout(
        () => fail?.(new Error(`ChatGPT did not finish answering within ${Math.round(timeoutMs / 1000)}s.`)),
        timeoutMs,
      );
      return settled.finally(() => clearTimeout(timer));
    },
    detach: () => cdp.detach().catch(() => undefined),
  };
}

/** The conversation POST a turn is waiting on, with what the submit check needs to know about it. */
interface TurnCapture {
  turn: Promise<{ request: Request; response: Response }>;
  requested(): boolean;
  cancel(): void;
}

/** What stands between the held profile and a prompt. */
export type ChatGptReadiness = "ready" | "signed-out" | "challenged";

export type ChatGptContextLauncher = (
  userDataDir: string,
  options: { headless: boolean } & BrowserLaunch,
) => Promise<BrowserContext>;

const launchChatGptContext: ChatGptContextLauncher = (userDataDir, options) =>
  chromium.launchPersistentContext(userDataDir, options);

export interface ChatGptTurn {
  /** The verbatim `text/event-stream` body, for the delta applier to reassemble. */
  raw: string;
  /** Whether the outgoing message carried the web-search hint. */
  searchRequested: boolean;
  /** The prompt as ChatGPT recorded it, with the `@Web search` pill prefix removed. */
  prompt: string;
  /** The conversation the outgoing message actually carried, absent for a turn opening a new thread. */
  conversation?: string;
  /** The names of the files the outgoing message carried as attachments. */
  files: readonly string[];
  elapsedMs: number;
}

export interface AskOptions {
  search: boolean;
  /** When set, the turn must land in this conversation; a mismatch is a thrown error, not an answer. */
  conversation?: string;
  timeoutMs?: number;
  /** Uploaded through the composer before the prompt is typed. */
  files?: readonly ChatGptFilePayload[];
}

/** One entry of `GET /backend-api/conversations/<id>/files`, reduced to what the poll and download need. */
interface ChatGptLibraryFile {
  fileId: string;
  fileName: string;
  mimeType: string;
  bytes: number;
  /** `library_file_category`; only `image` satisfies the poll, so an uploaded text file cannot. */
  category: string;
  /** `state`; the item was measured absent until it is already `ready`. */
  state: string;
}

/** One image the turn produced beyond the first, named rather than written. */
export interface ChatGptImageFile {
  fileId: string;
  fileName: string;
  bytes: number;
}

export interface ChatGptImageTurn {
  /** The verbatim `text/event-stream` body, which for an image turn carries no image at all. */
  raw: string;
  /** The prompt as ChatGPT recorded it, with the `@Create image ` pill prefix removed. */
  prompt: string;
  conversation?: string;
  /** The image itself, base64-encoded, because `page.evaluate` returns JSON. */
  data: string;
  fileId: string;
  fileName: string;
  mimeType: string;
  /** The size the library endpoint reported, already checked against the fetched length. */
  bytes: number;
  width?: number;
  height?: number;
  additional: readonly ChatGptImageFile[];
  elapsedMs: number;
}

/**
 * What `askForImage` needs to know about the stream it captured, supplied by its caller.
 *
 * Inverted rather than imported, and for a reason narrower than layering: reassembling a ChatGPT stream
 * is `src/services/chatgpt/delta.ts`'s job, and a second, subtly different applier living here is
 * precisely the failure that module exists to prevent — a naive one reconstructs fluent, well-formed,
 * badly truncated prose and raises nothing. So the one caller that already owns that applier hands it
 * in, and this file holds no copy of it.
 */
export interface ChatGptStreamReader {
  /** The conversation the turn landed in. A turn opening a new thread learns its id only from here. */
  conversation(raw: string): string | undefined;
  /**
   * Any assistant text the stream carried.
   *
   * For an image turn there is normally none — the only message is a `tool` message with empty parts.
   * When there is, it is the model declining, and that text is what separates a refusal from slowness.
   */
  assistantText(raw: string): string | undefined;
}

export interface ImageOptions {
  /** When set, the turn must land in this conversation; a mismatch is a thrown error, not an image. */
  conversation?: string;
  timeoutMs?: number;
  /** Refuses a file larger than this before any of its bytes are fetched. */
  maxBytes: number;
  stream: ChatGptStreamReader;
}

/**
 * A daemon holds this profile for as long as the user leaves it running, so the shared profile lock's
 * ten-minute age backstop would steal it mid-session. Only a dead owner may be displaced here.
 */
function createChatGptLock(profile: string): DirectoryLock {
  return createDirectoryLock({
    directory: profileLockDirectory(profile),
    timeoutMs: 0,
    retryMs: 1,
    stale: (owner, { isProcessAlive }) => !isProcessAlive(owner.pid),
    contended: (owner: LockOwner | undefined) => {
      const holder = owner ? ` (pid ${owner.pid})` : "";
      return new Error(
        `The ChatGPT browser profile is already held${holder}. ` +
          `Only one "mini-edith chatgpt serve" can run at a time; stop it with: mini-edith chatgpt stop`,
      );
    },
  });
}

/**
 * Every element that may be the composer: the stable id, the accessible role for a build that renames
 * it, and bare `contenteditable` as the last resort.
 *
 * A selector list matches in document order, not in the order written here, so these are only ever read
 * through `visibleComposer`. Measured on Nov 20 2026: after Create image is chosen, the page keeps a
 * hidden second editor (`aria-label="Ask ChatGPT"`, no id) ahead of the real one, and `.first()` on the
 * bare list resolved to it, so every click waited out its 30s timeout on "element is not visible".
 */
const composerSelectors = [
  "#prompt-textarea",
  'div[contenteditable="true"][role="textbox"]',
  'div[contenteditable="true"]',
].join(", ");

/** The composer the user would type into: the first visible match, wherever a hidden copy sits. */
function visibleComposer(page: Page): Locator {
  return page.locator(composerSelectors).filter({ visible: true }).first();
}

/** How long one click on the composer may wait, and how many fresh attempts it gets; see `focusComposer`. */
const composerClickAttemptMs = 2_000;
const composerClickAttempts = 5;

/** How many times a clear selects everything and deletes it; see `clearComposer`. */
const composerClearRounds = 5;

/**
 * How much of a prompt one paste carries, in characters. A precaution: measured on Dec 26 2026, ChatGPT turns
 * an ordinary paste of 10,000 UTF-16 units or more into an uploaded file. With Shift held, as here, it did
 * not, and 4,000 characters are at most 8,000 units either way.
 */
const promptPieces = /.{1,4000}/gsu;

function firstLine(error: unknown): string {
  return error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error);
}

/**
 * The line of a Playwright call log that says why an element was not actionable — not visible, not
 * stable, covered — skipping the retry lines around it, which carry nothing.
 */
function lastCallLine(error: unknown): string {
  if (!(error instanceof Error)) return "";
  return (
    error.message
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\[[0-9;]*m/g, "")
      .split("\n")
      .map((line) => line.trim().replace(/^- /, ""))
      .filter((line) => line !== "" && !/^(waiting \d+ms|retrying|Call log:)/.test(line))
      .at(-1) ?? ""
  );
}

/**
 * The composer's send control. The build of Nov 11 2026 gives it no test id: it is the composer form's
 * submit button, named "Send", and it exists only while the composer holds text (empty, the same slot is
 * "Start Voice"). The older test id, id, and name stay as fallbacks for a build that brings them back.
 */
const sendButtonSelectors = [
  'form[data-chatgpt-composer] button[type="submit"]',
  'form button[aria-label="Send"]',
  '[data-testid="send-button"]',
  "#composer-submit-button",
  'button[aria-label="Send prompt"]',
].join(", ");

/**
 * The popups a composer keystroke can open, which take Enter for themselves while they are showing.
 *
 * Read for the submit log only, so a hang names what was on screen; nothing is clicked through these.
 */
const composerPopupSelectors = ['[role="listbox"]', '[role="menu"]', "[data-radix-popper-content-wrapper]"].join(", ");

/** How long one submit attempt is given to show that the turn left the page. */
const submitVerifyMs = 5_000;
const submitPollMs = 250;

/** How long a click on the send control may wait for it to become actionable before the next attempt. */
const sendClickTimeoutMs = 3_000;

/**
 * The ways a typed prompt is submitted, in order. Each later attempt runs only when the earlier ones left
 * the prompt sitting in the composer with no conversation request sent.
 *
 * The button comes first because a keystroke can be taken by the composer itself: measured on Nov 11
 * 2026, a prompt containing `@name |` left ChatGPT's `@` mention suggestion active, with nothing drawn
 * on screen, and it swallowed Enter, so the turn waited out its whole timeout with the text still in the
 * composer. Escape releases that suggestion before the keyboard fallbacks, and the button is tried once
 * more after it has.
 */
export const submitMethods = ["send-button", "escape-enter", "send-button-retry", "control-enter"] as const;
export type SubmitMethod = (typeof submitMethods)[number];

/** Said when every submit attempt left the prompt in the composer, instead of waiting out the turn. */
export const submitRefusedMessage =
  "The prompt was typed but ChatGPT did not accept it: the send button and Enter both left it in the composer.";

/** Adds to an error raised once a submit was attempted that sending the prompt again could ask it twice. */
export function mayHaveBeenSent(error: unknown, conversation?: string): MiniEdithError {
  const reason = error instanceof Error ? error.message : String(error);
  const command = conversation === undefined ? "list" : `read ${conversation}`;
  return new MiniEdithError(
    error instanceof MiniEdithError ? error.code : "UPSTREAM_ERROR",
    `${reason.trimEnd().replace(/([^.!?])$/, "$1.")} The prompt may have been sent; ` +
      `look for it with \`mini-edith chatgpt ${command}\` before sending it again.`,
    { area: "chatgpt", cause: error },
  );
}

/** What the page looked like around a submit, reduced to fields a log record may carry. */
interface ComposerState {
  sendButton: "enabled" | "disabled" | "missing";
  composerChars: number;
  popups: string;
  focused: boolean;
}

/** Tries each locator in order and reports which one matched, so a UI change narrows to one selector. */
async function clickFirst(candidates: ReadonlyArray<{ name: string; locator: () => Locator }>): Promise<string> {
  const failures: string[] = [];
  for (const candidate of candidates) {
    try {
      await candidate.locator().first().click({ timeout: 5_000 });
      return candidate.name;
    } catch (error) {
      failures.push(`${candidate.name}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    }
  }
  throw new Error(`No ChatGPT control matched. Tried:\n${failures.join("\n")}`);
}

/** The composer menu entry that opens the file chooser, measured on the build of Nov 14 2026. */
const attachMenuLabel = "Add photos & files";
/** How long the file chooser may take to open after its menu entry is clicked. */
const attachChooserTimeoutMs = 10_000;
const attachPollMs = 250;
/**
 * How long the chosen files may take to start uploading. Measured: the first file's registration
 * followed `setFiles` within a second, and a selection the composer refuses, such as one file over its
 * count, starts nothing and shows no tile, so waiting out the turn's whole timeout would tell nothing more.
 */
const attachStartTimeoutMs = 15_000;
/** The call that registers each file before its bytes are stored. */
const uploadRegisterPath = "/backend-api/files";
/** Each attached file's tile in the composer, named by its remove button. */
const attachmentTileSelector = '[data-composer-attachments] button[aria-label^="Remove "]';
/** Bounds the leftover-tile cleanup, so a remove button that never removes cannot loop forever. */
const maxDiscardedAttachments = 20;

/**
 * The call that ends one file's upload, measured once per file after `POST /backend-api/files` and the
 * `PUT` of its bytes to `*.oaiusercontent.com`. Its body is an event stream the page stops reading,
 * aborting the request, once the file is ready.
 */
const uploadProcessedPath = "/backend-api/files/process_upload_stream";

/**
 * Whether a request is one of the three steps every file's upload takes: registering the file, storing
 * its bytes on `*.oaiusercontent.com`, and processing it. Their failure is the upload's.
 *
 * The page's other file calls are not steps: measured on a follow-up, `upload_reservations` answered 429
 * and the file still uploaded and was sent, so refusing the turn on it would fail a working upload.
 */
export function isUploadStep(url: URL): boolean {
  if (url.hostname.endsWith(".oaiusercontent.com")) return true;
  if (url.hostname !== "chatgpt.com") return false;
  return url.pathname === uploadRegisterPath || url.pathname === uploadProcessedPath;
}

/**
 * The processing call's body with retrieval indexing turned off, or `undefined` to send it unchanged.
 *
 * Measured on November 20, 2026: with `index_for_retrieval: true` the stream reached `file_ready`, then
 * sent `file.indexing.in_progress` every ten seconds for as long as it was watched (over five minutes),
 * and the tile stayed "Processing" with Send disabled. The same body with the flag off completed in about
 * three seconds and the file was still read, so mini-edith never waits on library indexing.
 */
export function withoutRetrievalIndexing(body: string | null): string | undefined {
  if (body === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.index_for_retrieval !== true) return undefined;
  return JSON.stringify({ ...record, index_for_retrieval: false });
}

/**
 * Pauses only the page's processing calls on `cdp` and sends each on with `withoutRetrievalIndexing`'s body;
 * the returned function stops pausing them.
 *
 * Not `page.route`: in the held daemon it enabled interception for every URL on every session the page
 * had ever had, one of them answered "Session with given id not found", and the route never registered,
 * so the turn hung before the file was chosen (measured November 20, 2026).
 */
export async function rewriteUploadProcessing(cdp: CDPSession): Promise<() => Promise<void>> {
  cdp.on("Fetch.requestPaused", (event) => {
    const { request } = event;
    const body =
      request.postData ??
      (request.postDataEntries?.length
        ? Buffer.concat(request.postDataEntries.map((entry) => Buffer.from(entry.bytes ?? "", "base64"))).toString(
            "utf8",
          )
        : null);
    let postData: string | undefined;
    try {
      const url = new URL(request.url);
      if (url.hostname === "chatgpt.com" && url.pathname === uploadProcessedPath) {
        postData = withoutRetrievalIndexing(body);
      }
    } catch {
      // An unparseable URL is sent on unchanged.
    }
    const resumed =
      postData === undefined
        ? cdp.send("Fetch.continueRequest", { requestId: event.requestId })
        : cdp.send("Fetch.continueRequest", {
            requestId: event.requestId,
            postData: Buffer.from(postData, "utf8").toString("base64"),
          });
    resumed.catch(() => undefined);
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: `*${uploadProcessedPath}*`, requestStage: "Request" }] });
  return async () => {
    await cdp.detach().catch(() => undefined);
  };
}

/** How long the tools menu is given to paint before its entry is declared missing: 25 polls, so 5s. */
const toolMenuPollMs = 200;
const toolMenuPolls = 25;

/**
 * Clicks an entry in the composer's tools menu by its label, ignoring that label in the transcript.
 *
 * A conversation that already used a tool renders that tool's pill inside its own user turn, so once a
 * thread holds one image or one search, a page-wide text match finds the transcript copy first and
 * clicks a paragraph. The menu never opens, the tool is never enabled, and the turn fails much later
 * with the model answering in plain text — measured on a `--continue` image, where the first attempt
 * succeeded on an empty thread and every later one failed. The menu entry is therefore chosen for what
 * it is, a `button`, not only for what it is not: the transcript copy is a pill span inside a paragraph
 * and sits in no button. Excluding the transcript by its markers alone was not enough. Until Nov 2026
 * every turn carried `data-testid="conversation-turn-*"`; measured Nov 26 2026 the page had none, the
 * turn was `[data-turn-key]`, the transcript copy matched first, and every `--continue` image failed
 * with the prompt sent as plain text. Both turn markers stay excluded, in case a turn ever holds a
 * button of the same name.
 *
 * The sidebar is the other copy. ChatGPT titles an image chat after the tool, so once one image has
 * been drawn the history holds a link named exactly "Create image" ahead of the menu in the page.
 * Measured Nov 20 2026: clicking it opened that old chat, the prompt was sent there as plain text, and
 * the turn failed without the image hint. A menu entry is a button, never a link, so links are skipped.
 *
 * The wait is part of the same defence: with the menu still painting there are no candidates outside
 * the transcript, and returning early would click the wrong one for a different reason.
 */
async function clickToolMenuItem(page: Page, label: string): Promise<string> {
  const candidates = page.getByText(label, { exact: true });
  const inMenu = (nodes: Element[]): number =>
    nodes.findIndex(
      (node) =>
        node.closest("button") !== null &&
        node.closest('[data-testid^="conversation-turn"], [data-turn-key], a[href], nav') === null,
    );
  for (let poll = 0; poll < toolMenuPolls; poll++) {
    const index = await candidates.evaluateAll(inMenu);
    if (index >= 0) {
      await candidates.nth(index).click({ timeout: toolMenuPolls * toolMenuPollMs });
      return `text=${label} in a menu button at ${index}`;
    }
    await page.waitForTimeout(toolMenuPollMs);
  }
  throw new Error(
    `The composer's tools menu showed no "${label}" entry in a menu button outside the conversation transcript.`,
  );
}

/**
 * The pills that serialize no offsets, matched literally and exactly.
 *
 * Deliberately a closed list rather than a `/^@[A-Z][a-z ]+ /` rule: under a pattern, a prompt that
 * legitimately begins `@Create image` would be indistinguishable from a pill and silently truncated,
 * whereas an exact known-pill match is a bounded claim. The trailing space is part of the literal, so
 * `@Create images of x` is not a pill.
 */
export const pillPrefixes = ["@Create image "] as const;

/**
 * Strips the pill prefix ChatGPT serializes into the prompt text.
 *
 * The pill is not user text: for `@Web search ` the `custom_symbol_offsets` field marks its range as an
 * `ecosystemMention`, so echoing `parts[0]` verbatim would report a prompt the user never typed. The
 * Create image pill was measured serializing `custom_symbol_offsets: null`, so a literal fallback runs
 * when no offsets are supplied and the request carries the image tool's hint, without which those words are
 * the user's own. That fallback matters beyond the echo: without it the pill's extra
 * characters could stand in for lost ones when `promptLoss` compares the prompt with what was sent.
 */
export function stripPillPrefix(
  part: string,
  offsets: readonly { startIndex?: number; endIndex?: number }[],
  imageRequested = false,
): string {
  let text = part;
  for (const offset of [...offsets].sort((left, right) => (right.startIndex ?? 0) - (left.startIndex ?? 0))) {
    const start = offset.startIndex;
    const end = offset.endIndex;
    if (typeof start !== "number" || typeof end !== "number") continue;
    text = text.slice(0, start) + text.slice(Math.min(end, text.length));
  }
  if (imageRequested && offsets.length === 0) {
    for (const pill of pillPrefixes) {
      if (text.startsWith(pill)) {
        text = text.slice(pill.length);
        break;
      }
    }
  }
  return text.trim();
}

/**
 * Splits a prompt into the lines the composer must show, one paragraph each.
 *
 * CRLF and a lone CR collapse to one break first, so a prompt pasted from Windows or an editor that ends
 * lines with `\r` produces one line break per line rather than two.
 */
export function splitPromptLines(prompt: string): string[] {
  return prompt.replace(/\r\n?/g, "\n").split("\n");
}

/**
 * Pastes the pieces of a prompt one after the other. Runs in the page, so it may use nothing outside itself.
 *
 * Shift is held around them, which is how the page tells "paste as plain text" from an ordinary paste. The
 * ordinary one turns a piece that is nothing but a URL into a link, and one link makes ChatGPT send the
 * whole prompt with its Markdown escaped. All in one call, so no other input can come between two pieces.
 */
export function pasteIntoComposer(composer: Node, pieces: readonly string[]): void {
  const shift = (type: "keydown" | "keyup"): boolean =>
    composer.dispatchEvent(new KeyboardEvent(type, { key: "Shift", shiftKey: type === "keydown", bubbles: true }));
  shift("keydown");
  for (const piece of pieces) {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", piece);
    composer.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }
  shift("keyup");
}

/**
 * Reads the composer's text, one line per paragraph. Runs in the page, so it may use nothing outside itself.
 *
 * Not `innerText`, which prints a blank line between two paragraphs and so cannot tell one break from two.
 * Skipped are the parts the editor draws and the user cannot edit, which are a tool's pill and a link's
 * icon, and the `<br>` ProseMirror keeps in an empty paragraph.
 */
export function readComposerText(composer: Node): string {
  const textOf = (node: Node): string => {
    if (node.nodeType === 3) return node.nodeValue ?? "";
    if (node.nodeType !== 1) return "";
    const element = node as Element;
    if (element.getAttribute("contenteditable") === "false") return "";
    if (element.nodeName === "BR") return element.classList.contains("ProseMirror-trailingBreak") ? "" : "\n";
    return Array.from(element.childNodes, textOf).join("");
  };
  return Array.from(composer.childNodes, textOf).join("\n");
}

/**
 * Describes how the composer's text differs from the prompt, or `undefined` when it holds all of it.
 *
 * Exact apart from what the editor itself changes: the form of a line break, a space shown as a
 * non-breaking one, and the space it puts between a tool's pill and the text, for which leading white
 * space is ignored. The description carries counts and a line number, never the prompt's text.
 */
export function composerMismatch(prompt: string, shown: string): string | undefined {
  const comparable = (text: string): string => splitPromptLines(text).join("\n").replaceAll("\u00a0", " ").trimStart();
  return textDifference(comparable(prompt), comparable(shown));
}

/** Describes where `actual` leaves `expected`, in counts and a line number, or `undefined` when they are equal. */
export function textDifference(expected: string, actual: string): string | undefined {
  if (actual === expected) return undefined;
  const expectedLines = expected.split("\n");
  const actualLines = actual.split("\n");
  const line = expectedLines.findIndex((text, index) => text !== actualLines[index]);
  return (
    `it held ${actual.length} characters where the prompt has ${expected.length}, ` +
    `and they first differ on line ${(line < 0 ? expectedLines.length : line) + 1}`
  );
}

/**
 * Reads the names of the files an outgoing conversation body carries.
 *
 * The attachments ride on the user message's `metadata.attachments`, one entry per uploaded file with
 * its `name`. Anything not shaped that way contributes nothing, so a changed body reports the files as
 * missing rather than as sent.
 */
export function sentAttachments(body: unknown): string[] {
  const messages = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return [];
  const message = messages[0] as { metadata?: { attachments?: unknown } } | undefined;
  const attachments = message?.metadata?.attachments;
  if (!Array.isArray(attachments)) return [];
  const names: string[] = [];
  for (const attachment of attachments as unknown[]) {
    const name = (attachment as { name?: unknown } | null)?.name;
    if (typeof name === "string") names.push(name);
  }
  return names;
}

/**
 * Whether ChatGPT's name for an attachment is the file a turn asked for.
 *
 * Uploads are kept in the account's file library, and a name already there comes back numbered before
 * its extension: a second `notes.md` was measured attaching, tiled, and sent as `notes(4).md`, and on
 * November 20, 2026 as `note(20261120-110902).md`, stamped with the upload time. So the exact name or
 * either numbered form counts, and nothing looser does.
 */
export function attachmentNameMatches(expected: string, actual: string): boolean {
  if (actual === expected) return true;
  const dot = expected.lastIndexOf(".");
  const [stem, extension] = dot > 0 ? [expected.slice(0, dot), expected.slice(dot)] : [expected, ""];
  if (!actual.startsWith(`${stem}(`) || !actual.endsWith(`)${extension}`)) return false;
  return /^\d+(?:-\d+)?$/.test(actual.slice(stem.length + 1, actual.length - extension.length - 1));
}

/**
 * Compares the files a turn asked for with the attachments its body carried, one for one.
 *
 * Returns the error to throw, or `undefined` when every file was attached exactly once and nothing else
 * was. An extra attachment is refused as well as a missing one, because a tile left over from an earlier
 * interrupted turn would otherwise travel with this prompt unasked.
 */
export function missingAttachments(expected: readonly string[], sent: readonly string[]): string | undefined {
  const remaining = [...sent];
  for (const name of expected) {
    let index = remaining.indexOf(name);
    if (index < 0) index = remaining.findIndex((candidate) => attachmentNameMatches(name, candidate));
    if (index < 0) return `file ${name} was not attached.`;
    remaining.splice(index, 1);
  }
  if (remaining.length > 0) {
    return `ChatGPT sent attachments that were not asked for: ${remaining.join(", ")}.`;
  }
  return undefined;
}

/** Reduces text to its letters and digits in any script, discarding what an editor may rewrite around them. */
function letters(text: string): string[] {
  return Array.from(
    text
      .normalize("NFC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ""),
  );
}

/**
 * Describes how a prompt arrived incomplete, or `undefined` when nothing was lost.
 *
 * Equality is the wrong test: an editor that takes the prompt as Markdown sends it back with more text than
 * it was given, such as `\-` for `-` and `[url](url)` for a bare URL. It only ever adds, so the prompt's
 * letters and digits must all be there, in order, with anything between them.
 */
export function promptLoss(requested: string, recorded: string): string | undefined {
  const sent = letters(requested);
  let found = 0;
  for (const letter of letters(recorded)) if (letter === sent[found]) found++;
  if (found === sent.length) return undefined;
  return `only the first ${found} of its ${sent.length} letters and digits arrived in order`;
}

export class ChatGptBrowser {
  private context: BrowserContext | undefined;
  private page: Page | undefined;
  private held: LockHandle | undefined;
  /** Resolved unless a window swap is in flight; see `relaunch`. */
  private transition: Promise<void> = Promise.resolve();
  /**
   * The context mini-edith itself asked to close, compared by identity rather than by a flag it would have to
   * clear. A `relaunch` closes one context deliberately and opens another, and Playwright emits `close`
   * asynchronously, so a flag reset in a `finally` could race the event it exists to suppress.
   */
  private deliberateClose: BrowserContext | undefined;
  /** Told when the window goes away without mini-edith asking; see `onWindowLost`. */
  private windowLost: (() => void) | undefined;
  /** The context closed so a plain window can use the profile, whose close must not release the lock. */
  private retained: BrowserContext | undefined;
  /** True while the profile is lent to a plain window, so `status` answers without waiting it out. */
  private clearing = false;
  /** Whether the current turn got as far as a submit attempt; the daemon runs one turn at a time. */
  private submitAttempted = false;

  constructor(
    private readonly config: Config,
    private readonly logger?: Logger,
    private readonly launch: ChatGptContextLauncher = launchChatGptContext,
    private readonly lock: DirectoryLock = createChatGptLock(config.chatgptProfile),
    private readonly clearance: (options: ClearanceOptions) => Promise<ClearanceOutcome> = passCheckInPlainBrowser,
  ) {}

  /**
   * Launches the profile and navigates to ChatGPT. Does not require a signed-in session.
   *
   * `visible` is for sign-in only. Every other launch is minimized, so a held session does not occupy
   * the desktop, and it is still a real headed browser rather than a headless one.
   */
  async start(visible = false): Promise<void> {
    if (this.context) return;
    await this.launchProfile(visible);
    await measureAction("chatgpt.goto", this.logger, () =>
      this.page!.goto(`${chatgptOrigin}/`, { waitUntil: "domcontentloaded" }),
    );
  }

  /**
   * Takes the profile lock and opens a window on it, without navigating anywhere.
   *
   * Split out of `start` for `importSession`, which must not navigate: a page load before the imported
   * cookies land spends the profile's anonymity on a request that was going to be replaced anyway, and
   * Cloudflare answers an anonymous load on this origin with an interstitial.
   */
  private async launchProfile(visible: boolean, retained?: LockHandle): Promise<void> {
    if ("Bun" in globalThis && this.launch === launchChatGptContext) {
      throw new Error("mini-edith browser commands require Node.js. Run: bun run dev -- <args>");
    }
    await mkdir(this.config.chatgptProfile, { recursive: true, mode: 0o700 });
    const held = retained ?? (await this.lock.acquire());
    let context: BrowserContext;
    try {
      // Headless is not a configurable choice here: Cloudflare answers a headless launch on this
      // profile with a 403 interstitial even when the profile is fully authenticated.
      context = await measureAction(`chatgpt.launch ${visible ? "visible" : "minimized"}`, this.logger, () =>
        this.launch(this.config.chatgptProfile, { headless: false, ...this.config.browser }),
      );
    } catch (error) {
      await held.release();
      throw error;
    }
    this.context = context;
    this.held = held;
    context.once("close", () => {
      this.context = undefined;
      this.page = undefined;
      if (this.retained !== context) void held.release();
      // A window mini-edith did not close is a human closing it, and that is an instruction to stop rather
      // than a fault to absorb. Announcing it is what keeps a daemon from outliving its only browser
      // and answering `status` about a session that no longer exists.
      if (this.deliberateClose !== context) this.windowLost?.();
    });
    this.page = context.pages()[0] ?? (await context.newPage());
    // Placed before the navigation so the window spends as little time on screen as possible.
    await this.setWindowState(visible ? normalWindow : minimizedWindow);
  }

  /**
   * Writes a session imported from another browser into this profile, and reports what took.
   *
   * Cookies already on ChatGPT's domains are dropped first, including leftovers an import will not
   * carry: `addCookies` merges, and a previous Playwright `cf_clearance` surviving a second import is
   * what kept this profile in Cloudflare's interstitial. The whole operation is one open-and-close,
   * because that is what makes it durable: Chromium holds its cookie jar in memory and writes it on a
   * clean close, so a context that is killed rather than closed leaves a profile that reports a
   * successful import and carries nothing.
   *
   * The lock is the daemon's, and contention is deliberately not handled here — `createChatGptLock`
   * already refuses with the instruction to stop the running session, which is the correct answer to an
   * import that would otherwise overwrite the cookie jar of a browser that is using it.
   *
   * The import then lends the profile to a plain browser window once, under the same lock, so the
   * profile starts with a Cloudflare clearance that a real browser earned. A clearance the held session
   * earned for itself is rejected on its next launch (decision 018), a block a new import
   * would otherwise meet a prompt or two later.
   *
   * Returns the names of the session cookies present afterwards, and how the clearance went. Names,
   * never values: the caller's job is to report whether a session landed, and nothing downstream has
   * any use for the token itself.
   */
  async importSession(
    cookies: readonly ImportedCookie[],
  ): Promise<{ sessionCookies: readonly string[]; clearance: ClearanceOutcome | "failed" }> {
    await this.launchProfile(false);
    let sessionCookies: readonly string[];
    try {
      const context = this.requireContext();
      await measureAction("chatgpt.import", this.logger, () =>
        replaceImportedCookies(context, chatgptImportTarget, cookies),
      );
      sessionCookies = sessionCookieNames(chatgptImportTarget, await context.cookies(chatgptOrigin));
    } catch (error) {
      await this.close();
      throw error;
    }
    const held = await this.closeRetainingLock();
    try {
      return { sessionCookies, clearance: await this.passCheckOutsidePlaywright() };
    } finally {
      await held.release();
    }
  }

  /**
   * Closes the window, flushing its cookie jar to disk, and hands back the profile lock still held.
   *
   * A plain window is about to use the profile, and releasing the lock in between would let another
   * `serve` take it for the length of that window.
   */
  private async closeRetainingLock(): Promise<LockHandle> {
    const context = this.requireContext();
    const held = this.held;
    if (!held) throw new Error(noBrowserMessage);
    this.retained = context;
    this.deliberateClose = context;
    await measureAction("chatgpt.close", this.logger, () => context.close());
    this.held = undefined;
    return held;
  }

  /** Runs the plain window, turning anything it throws into a logged outcome rather than a failure. */
  private async passCheckOutsidePlaywright(): Promise<ClearanceOutcome | "failed"> {
    try {
      const outcome = await measureAction("chatgpt.clearance", this.logger, () =>
        this.clearance({ profile: this.config.chatgptProfile, launch: this.config.browser, logger: this.logger }),
      );
      this.logger?.log({ level: "info", message: "chatgpt.clearance outcome", fields: { outcome } });
      return outcome;
    } catch (error) {
      this.logger?.log({
        level: "warn",
        message: "chatgpt.clearance plain window failed",
        fields: { reason: error instanceof Error ? error.message.split("\n")[0] : String(error) },
      });
      return "failed";
    }
  }

  /**
   * Swaps the held window for a plain one until the check passes, then relaunches minimized.
   *
   * The relaunch happens whatever the outcome, because the daemon must keep a window either way; only
   * a relaunch that itself fails gives the lock up, and `launchProfile` does that on its way out.
   */
  private async clearInPlainBrowser(): Promise<boolean> {
    this.clearing = true;
    try {
      const held = await this.closeRetainingLock();
      const outcome = await this.passCheckOutsidePlaywright();
      await this.launchProfile(false, held);
      return outcome === "cleared";
    } finally {
      this.clearing = false;
    }
  }

  /**
   * Minimizes or restores the browser window through CDP.
   *
   * Failure is logged and swallowed: an unhidden window is a cosmetic fault, and refusing to serve over
   * it would turn a nuisance into an outage. The capability is probed rather than assumed so a context
   * that does not implement CDP still starts.
   */
  private async setWindowState(bounds: typeof minimizedWindow | typeof normalWindow): Promise<void> {
    const context = this.requireContext();
    if (typeof context.newCDPSession !== "function") return;
    try {
      const cdp = await context.newCDPSession(this.requirePage());
      const { windowId } = await cdp.send("Browser.getWindowForTarget");
      await cdp.send("Browser.setWindowBounds", { windowId, bounds });
      await cdp.detach();
    } catch (error) {
      this.logger?.log({
        level: "warn",
        message: "chatgpt.window state could not be set",
        fields: { reason: error instanceof Error ? error.message.split("\n")[0] : String(error) },
      });
    }
  }

  /**
   * Whether the session cookie is present, which is the only proof of an authenticated account.
   *
   * The composer is deliberately not the test. ChatGPT renders a composer to logged-out visitors, so a
   * DOM probe reports a ready session on an anonymous profile and the turn then never sends.
   */
  private async authenticated(): Promise<boolean> {
    const cookies = await this.requireContext().cookies(chatgptOrigin);
    return sessionCookieNames(chatgptImportTarget, cookies).length > 0;
  }

  /**
   * Whether the profile carries an account session, without waiting on the composer.
   *
   * `serve` needs this to choose a visible or an off-screen window, and that choice must not pay the
   * composer timeout on a profile that has no session at all.
   */
  async hasAccountSession(): Promise<boolean> {
    await this.settled();
    return this.authenticated();
  }

  /**
   * Closes the current window and reopens the same profile in the other visibility mode.
   *
   * Chromium writes its cookie jar on close, so the session a human just created is durable on disk
   * before the next launch reads it. The swap is published on `transition` so a prompt that arrives
   * while the window is being replaced waits for the new context instead of failing on the closed one.
   */
  async relaunch(visible: boolean): Promise<void> {
    this.transition = (async () => {
      await this.close();
      await this.start(visible);
    })();
    await this.transition;
  }

  /** Waits out any window swap in progress. Failures belong to whoever started the swap, not here. */
  private async settled(): Promise<void> {
    await this.transition.catch(() => undefined);
  }

  /**
   * Registers the one listener told that the window closed without mini-edith asking.
   *
   * One listener rather than a list, because the only caller is `serve`, which owns both this browser and
   * the daemon in front of it. A window swap is not a loss and does not fire it.
   */
  onWindowLost(listener: () => void): void {
    this.windowLost = listener;
  }

  /**
   * Whether a window is currently owned at all.
   *
   * Separate from `signedIn` because collapsing the two is what made a daemon whose window had been
   * closed report an ordinary signed-out session, sending a reader after a sign-in that was never the
   * problem. A swap in flight is not a lost window, so this waits it out like every other reader.
   */
  async started(): Promise<boolean> {
    if (this.clearing) return true;
    await this.settled();
    return this.context !== undefined;
  }

  /** Whether the profile carries an account session and the composer is ready to accept a prompt. */
  async signedIn(timeoutMs = 5_000): Promise<boolean> {
    return (await this.readiness(timeoutMs)) === "ready";
  }

  /**
   * Why a prompt could or could not be sent right now.
   *
   * A challenge is reported apart from a missing session because the two have opposite remedies: a
   * challenge is cleared in the window, and re-importing or signing in again only spends another
   * navigation on the same interstitial. The challenge is checked before the composer wait as well as
   * after it, so a page already parked on it does not pay the whole timeout to say so.
   */
  async readiness(timeoutMs = 5_000): Promise<ChatGptReadiness> {
    if (this.clearing) return "challenged";
    await this.settled();
    if (!(await this.authenticated())) return "signed-out";
    if (await this.onChallenge()) return "challenged";
    if (await this.composerReady(timeoutMs)) return "ready";
    return (await this.onChallenge()) ? "challenged" : "signed-out";
  }

  /** Whether the window is parked on Cloudflare's interstitial, for `status` to report. */
  async challenged(): Promise<boolean> {
    if (this.clearing) return true;
    await this.settled();
    return this.onChallenge();
  }

  /**
   * Reads the page's URL and title defensively, since both are asked mid-navigation, when Playwright may
   * throw because the execution context was just replaced.
   */
  private async onChallenge(): Promise<boolean> {
    const page = this.page;
    if (!page) return false;
    try {
      return isCloudflareChallenge(page.url(), await page.title());
    } catch {
      return false;
    }
  }

  /**
   * Gets the page past Cloudflare's interstitial by passing the check once outside Playwright.
   *
   * The held window cannot pass it: measured Oct 3–5 2026, the challenge re-ran for as long as it was
   * left, visible or not. So the window is closed, the same browser opens ChatGPT on the same profile
   * without automation, and once that has earned a clearance the held window comes back and repeats the
   * navigation. Decision 018 records why that is passing the check rather than evading it.
   */
  private async passChallenge(target: string): Promise<void> {
    if (!(await this.onChallenge())) return;
    this.logger?.log({
      level: "warn",
      message: "chatgpt.cloudflare challenge",
      fields: { url: this.requirePage().url() },
    });
    if (await this.clearInPlainBrowser()) {
      await measureAction("chatgpt.goto", this.logger, () =>
        this.requirePage().goto(target, { waitUntil: "domcontentloaded" }),
      );
      if (!(await this.onChallenge())) {
        this.logger?.log({ level: "info", message: "chatgpt.cloudflare challenge cleared" });
        return;
      }
    }
    throw new Error(cloudflareChallengeMessage);
  }

  /** Refuses a turn that cannot be sent, naming the reason the reader can act on. */
  private async requireReady(): Promise<void> {
    const readiness = await this.readiness(composerTimeoutMs);
    if (readiness === "ready") return;
    if (readiness === "challenged") throw new Error(cloudflareChallengeMessage);
    throw new Error(`ChatGPT is not signed in. Run "mini-edith chatgpt serve" and complete sign-in in the window.`);
  }

  /**
   * Waits for the chat page itself, past any challenge, for `serve` to report readiness truthfully.
   *
   * The session cookie alone is not enough: it can be present while every navigation lands on
   * Cloudflare's interstitial.
   */
  async awaitReady(): Promise<ChatGptReadiness> {
    await this.settled();
    if (!(await this.authenticated())) return "signed-out";
    try {
      await this.passChallenge(`${chatgptOrigin}/`);
    } catch {
      return "challenged";
    }
    return this.readiness(composerTimeoutMs);
  }

  /**
   * Waits for a human to finish signing in, then confirms the composer appeared.
   *
   * The cookie is polled rather than awaited on a navigation, because the sign-in flow leaves several
   * intermediate pages and the account cookie is the one event common to all of them.
   */
  async waitForSignIn(timeoutMs = defaultSignInTimeoutMs): Promise<boolean> {
    const page = this.requirePage();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.authenticated()) return this.composerReady(Math.max(1_000, deadline - Date.now()));
      await page.waitForTimeout(signInPollMs);
    }
    return false;
  }

  private async composerReady(timeoutMs: number): Promise<boolean> {
    try {
      await visibleComposer(this.requirePage()).waitFor({ state: "visible", timeout: timeoutMs });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Sends one prompt and returns the whole streamed response.
   *
   * The response listener is registered before the send, because the stream begins before Playwright
   * finishes dispatching the keystroke that starts it. The body is read through `tapTurnStream` and
   * resolves at stream completion, which is exactly the boundary a single-shot command wants.
   */
  async ask(prompt: string, options: AskOptions): Promise<ChatGptTurn> {
    return this.markingSent(() => this.sendPrompt(prompt, options));
  }

  /** Runs one turn, whose errors say from the first submit attempt on that the prompt may have been sent. */
  private async markingSent<T>(turn: () => Promise<T>): Promise<T> {
    this.submitAttempted = false;
    try {
      return await turn();
    } catch (error) {
      throw this.submitAttempted ? mayHaveBeenSent(error) : error;
    }
  }

  private async sendPrompt(prompt: string, options: AskOptions): Promise<ChatGptTurn> {
    await this.settled();
    const page = this.requirePage();
    const context = this.requireContext();
    await this.requireReady();

    const timeoutMs = options.timeoutMs ?? defaultTurnTimeoutMs;
    const files = options.files ?? [];
    const startedAt = Date.now();
    const tap = await this.openStreamTap(context, page, timeoutMs);
    const capture = this.captureTurn(context, timeoutMs);

    // Before the pill, not after: `enableWebSearch` puts an `@Web search` mention in the composer, and a
    // clear that ran later would delete it along with the draft, costing the turn its citations.
    let request: Request;
    let response: Response;
    try {
      await this.clearComposer(page);
      if (files.length > 0) await this.attachFiles(context, page, files, startedAt + timeoutMs);
      if (options.search) await this.enableWebSearch(page);
      await this.enterPrompt(page, prompt);
      await this.submitPrompt(page, prompt, files.length, capture, startedAt + timeoutMs);
      ({ request, response } = await capture.turn);
    } catch (error) {
      capture.cancel();
      await tap?.detach();
      throw error;
    }
    const raw = await this.readTurnBody(tap, response);
    const sent = this.readRequest(request);
    // The outgoing body is the proof, as it is for search: a tile that never finished uploading, or a
    // file chooser that took nothing, sends the prompt without the file and the model answers without it.
    const missing = missingAttachments(
      files.map((file) => file.name),
      sent.attachments,
    );
    if (missing !== undefined) throw new Error(missing);

    if (options.search && !sent.searchRequested) {
      // A silent downgrade to an unsearched answer is worse than a failure: the citations the caller
      // asked for would simply be absent, and nothing would say why.
      throw new Error(
        "ChatGPT accepted the prompt without the web-search hint, so the answer would carry no citations. " +
          "The composer's tools menu has probably changed; check the Web search control.",
      );
    }
    const loss = promptLoss(prompt, sent.prompt);
    if (loss !== undefined) {
      // The outgoing body is the only ground truth for what was asked. Without this check a composer that
      // submits early answers a fragment of the prompt and reports success: the newline-as-Enter bug did
      // exactly that, sending line one as its own turn and streaming the rest away unread. Any future
      // change to how the composer accepts text fails here instead of quietly changing the question.
      throw new Error(
        `ChatGPT received only part of the prompt, so the answer would address the wrong question: ` + `${loss}.`,
      );
    }
    if (options.conversation !== undefined && sent.conversation !== options.conversation) {
      // Defence in depth behind the URL guard in `open`: this catches the narrower case where the
      // composer landed on the right page but the send itself attached to a different thread.
      throw new Error(
        `ChatGPT sent this turn to conversation ${sent.conversation ?? "(none)"}, not the requested ` +
          `${options.conversation}.`,
      );
    }
    return {
      raw,
      searchRequested: sent.searchRequested,
      prompt: sent.prompt,
      conversation: sent.conversation,
      // The caller's names rather than the library's numbered ones; `missingAttachments` matched them.
      files: files.map((file) => file.name),
      elapsedMs: Date.now() - startedAt,
    };
  }

  /**
   * Sends one image prompt and returns the generated file, not the stream.
   *
   * Deliberately not a flag on `ask`. `ask` treats the closing of the POST body as "the answer is in
   * hand", which for an image is not merely incomplete but wrong: that stream was measured closing after
   * 3.4 seconds carrying a single `tool` message with `parts: []`, while the file arrived roughly 34
   * seconds later over a websocket the stream only describes. So this is two phases — send, then poll
   * the library endpoint the page itself calls — and `ask()`'s callers inherit none of it.
   */
  async askForImage(prompt: string, options: ImageOptions): Promise<ChatGptImageTurn> {
    return this.markingSent(() => this.sendImagePrompt(prompt, options));
  }

  private async sendImagePrompt(prompt: string, options: ImageOptions): Promise<ChatGptImageTurn> {
    await this.settled();
    const page = this.requirePage();
    const context = this.requireContext();
    await this.requireReady();

    const timeoutMs = options.timeoutMs ?? defaultTurnTimeoutMs;
    const startedAt = Date.now();
    // Before the send, and load-bearing. A `--continue` into a thread that already holds an image
    // otherwise satisfies the first poll with that old image: a real PNG, from the right conversation,
    // answering a question the model has not finished. `origination_message_id` cannot substitute,
    // because this turn's stream carries no assistant message id to correlate against.
    const baseline = options.conversation ? await this.conversationFileIds(options.conversation) : new Set<string>();

    const tap = await this.openStreamTap(context, page, timeoutMs);
    const capture = this.captureTurn(context, timeoutMs);
    // Same ordering as `ask`: the clear precedes the pill, because a clear that ran afterwards would
    // delete the `@Create image` mention along with the draft and the turn would produce text instead.
    let request: Request;
    let response: Response;
    try {
      await this.clearComposer(page);
      await this.enableImageTool(page);
      await this.enterPrompt(page, prompt);
      await this.submitPrompt(page, prompt, 0, capture, startedAt + timeoutMs);
      ({ request, response } = await capture.turn);
    } catch (error) {
      capture.cancel();
      await tap?.detach();
      throw error;
    }
    const raw = await this.readTurnBody(tap, response);
    const sent = this.readRequest(request);

    if (!sent.imageRequested) {
      // Without this the turn quietly becomes a text answer with no image ever arriving, and the only
      // symptom would be the poll expiring a few minutes later against a conversation that was fine.
      throw new Error(
        "ChatGPT accepted the prompt without the image hint, so it answered in text rather than drawing. " +
          `The composer's tools menu has probably changed; check the Create image control. ${this.daemonLogHint()}`,
      );
    }
    const loss = promptLoss(prompt, sent.prompt);
    if (loss !== undefined) {
      throw new Error(
        `ChatGPT received only part of the prompt, so the image would depict the wrong thing: ` + `${loss}.`,
      );
    }
    if (options.conversation !== undefined && sent.conversation !== options.conversation) {
      throw new Error(
        `ChatGPT sent this turn to conversation ${sent.conversation ?? "(none)"}, not the requested ` +
          `${options.conversation}.`,
      );
    }
    // A turn opening a new thread carries no `conversation_id` in its request body, so the stream is
    // the only place its id appears before the image can be asked for.
    const conversation = sent.conversation ?? options.stream.conversation(raw);
    if (conversation === undefined) {
      throw new Error("ChatGPT did not report which conversation the image turn opened.");
    }

    const found = await this.awaitImage(conversation, baseline, startedAt + timeoutMs);
    if (!found) throw new Error(this.describeMissingImage(raw, conversation, options.stream, Date.now() - startedAt));
    const [first, ...additional] = found;
    if (first.bytes > options.maxBytes) {
      // Checked before the download hop, so a pathological file costs no transfer: the bytes cross a
      // socket base64-encoded inside one frame, and an unbounded one is unbounded memory twice over.
      throw new Error(
        `The generated image is ${first.bytes} bytes, above the ${options.maxBytes}-byte limit, so it was not fetched.`,
      );
    }

    const data = await this.downloadImage(first);
    const size = await this.imageSize(conversation, first.fileId);
    return {
      raw,
      prompt: sent.prompt,
      conversation,
      data,
      fileId: first.fileId,
      fileName: first.fileName,
      mimeType: first.mimeType,
      bytes: first.bytes,
      width: size?.width,
      height: size?.height,
      // Narrowed rather than passed through: a library record carries fields the caller has no use for,
      // and this shape is what crosses the socket and lands in `--json`.
      additional: additional.map((file) => ({ fileId: file.fileId, fileName: file.fileName, bytes: file.bytes })),
      elapsedMs: Date.now() - startedAt,
    };
  }

  /**
   * Turns on the Create image tool through the composer's tools menu.
   *
   * The entry is matched by text and no role, because the panel was measured carrying no
   * `role="menuitem"`, `role="menuitemradio"`, or `role="option"` at all — a role candidate here would
   * be a selector that cannot match, offered as if it were a fallback. `clickToolMenuItem` carries the
   * rest: on a thread that already holds an image, the label also appears in the transcript.
   */
  private async enableImageTool(page: Page): Promise<void> {
    await measureAction("chatgpt.image tool", this.logger, async () => {
      // Visible only, for the same reason as `visibleComposer`: a hidden composer carries its own copy.
      await clickFirst([
        {
          name: 'data-testid="composer-plus-btn"',
          locator: () => page.locator('[data-testid="composer-plus-btn"]').filter({ visible: true }),
        },
        {
          name: 'button[aria-label*="Add files"]',
          locator: () => page.locator('button[aria-label*="Add files"]').filter({ visible: true }),
        },
      ]);
      const matched = await clickToolMenuItem(page, "Create image");
      this.logger?.log({ level: "trace", message: "chatgpt.image control", fields: { selector: matched } });
    });
  }

  /**
   * The library file ids a conversation already holds.
   *
   * Public because the baseline it produces is the whole defence against returning a previous image,
   * and a property that silent is worth being able to assert on directly.
   */
  async conversationFileIds(conversation: string): Promise<Set<string>> {
    const files = await this.conversationFiles(conversation);
    return new Set(files.map((file) => file.fileId));
  }

  /**
   * Every library file the conversation reports, ready or not, in the endpoint's own order.
   *
   * `library_file_category` and `state` are read but not filtered here, because the baseline wants every
   * id — including one still arriving — while the poll wants only ready images.
   */
  private async conversationFiles(conversation: string): Promise<ChatGptLibraryFile[]> {
    const body = await this.apiFetch(
      "chatgpt.image files",
      `/backend-api/conversations/${conversation}/files?limit=200`,
    );
    const items = (body as { items?: unknown[] } | null)?.items;
    if (!Array.isArray(items)) return [];
    const files: ChatGptLibraryFile[] = [];
    for (const item of items) {
      if (item === null || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      if (typeof record.file_id !== "string") continue;
      files.push({
        fileId: record.file_id,
        fileName: typeof record.file_name === "string" ? record.file_name : record.file_id,
        mimeType: typeof record.mime_type === "string" ? record.mime_type : "application/octet-stream",
        bytes: typeof record.file_size_bytes === "number" ? record.file_size_bytes : 0,
        category: typeof record.library_file_category === "string" ? record.library_file_category : "",
        state: typeof record.state === "string" ? record.state : "",
      });
    }
    return files;
  }

  /**
   * Polls until the conversation holds a ready image it did not hold before, or the budget runs out.
   *
   * "Absent, then ready" is the measured predicate: across eleven polls no intermediate state was ever
   * observed, so an empty list is the ordinary answer rather than a fault, and there is no partial file
   * to guard against.
   */
  private async awaitImage(
    conversation: string,
    baseline: ReadonlySet<string>,
    deadline: number,
  ): Promise<ChatGptLibraryFile[] | undefined> {
    const page = this.requirePage();
    for (;;) {
      const fresh = (await this.conversationFiles(conversation)).filter(
        (file) => file.category === "image" && file.state === "ready" && !baseline.has(file.fileId),
      );
      if (fresh.length > 0) return fresh;
      if (Date.now() >= deadline) return undefined;
      await page.waitForTimeout(Math.min(imagePollMs, Math.max(0, deadline - Date.now())));
    }
  }

  /**
   * Explains a turn that produced no image, in the model's own words where it supplied any.
   *
   * A refusal and a slow generation are indistinguishable at the library endpoint — both are an
   * endpoint that never yields — so the retained stream is the only thing that can tell them apart.
   */
  private describeMissingImage(
    raw: string,
    conversation: string,
    stream: ChatGptStreamReader,
    elapsedMs: number,
  ): string {
    const refusal = stream.assistantText(raw);
    if (refusal) return `ChatGPT answered without generating an image: ${refusal}`;
    return (
      `ChatGPT generated no image within ${Math.round(elapsedMs / 1000)}s. ` +
      `The turn may still finish; look at ${chatgptOrigin}/c/${conversation}`
    );
  }

  /**
   * Fetches one library file's bytes, through the signed URL the download endpoint hands back.
   *
   * Two hops rather than one because the content lives behind a signature rather than behind the bearer
   * token, and the length is checked against the size the library reported, which was measured to match
   * exactly — so a truncated transfer fails here instead of being written to disk as a broken PNG.
   */
  private async downloadImage(file: ChatGptLibraryFile): Promise<string> {
    const body = await this.apiFetch("chatgpt.image download", `/backend-api/files/${file.fileId}/download`);
    const url = (body as { download_url?: unknown } | null)?.download_url;
    if (typeof url !== "string" || url.length === 0) {
      throw new Error(`ChatGPT returned no download URL for image ${file.fileId}.`);
    }
    const fetched = await this.fetchBytes(url);
    if (fetched.length !== file.bytes) {
      throw new Error(
        `The generated image arrived as ${fetched.length} bytes but the library reported ${file.bytes}. ` +
          "Nothing was written.",
      );
    }
    return fetched.data;
  }

  /** Reads a signed same-origin URL from page context and returns base64, since `evaluate` returns JSON. */
  private async fetchBytes(url: string): Promise<{ data: string; length: number }> {
    const page = this.requirePage();
    return measureAction("chatgpt.image bytes", this.logger, () =>
      page.evaluate(async (target: string) => {
        const response = await fetch(target);
        if (!response.ok) throw new Error(`ChatGPT answered ${response.status} for the image download.`);
        const bytes = new Uint8Array(await response.arrayBuffer());
        // Chunked, because spreading a megabyte into `String.fromCharCode` overflows the call stack.
        const chunk = 0x8000;
        let binary = "";
        for (let index = 0; index < bytes.length; index += chunk) {
          binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
        }
        return { data: btoa(binary), length: bytes.length };
      }, url),
    );
  }

  /**
   * The image's pixel dimensions, which the library endpoint does not report.
   *
   * Read from the conversation detail once, after the bytes are in hand, and never fatal: dimensions are
   * decoration beside a file that is already correct. That endpoint is not the poll target because two
   * mapping nodes were measured carrying the identical `asset_pointer` and it exposes no `state`.
   */
  private async imageSize(
    conversation: string,
    fileId: string,
  ): Promise<{ width: number; height: number } | undefined> {
    try {
      const detail = await this.apiFetch("chatgpt.image size", `/backend-api/conversation/${conversation}`);
      const mapping = (detail as { mapping?: unknown } | null)?.mapping;
      if (mapping === null || typeof mapping !== "object") return undefined;
      for (const node of Object.values(mapping as Record<string, unknown>)) {
        const parts = (node as { message?: { content?: { parts?: unknown[] } } } | null)?.message?.content?.parts;
        if (!Array.isArray(parts)) continue;
        for (const part of parts) {
          if (part === null || typeof part !== "object") continue;
          const record = part as Record<string, unknown>;
          if (record.content_type !== "image_asset_pointer") continue;
          if (typeof record.asset_pointer !== "string" || !record.asset_pointer.includes(fileId)) continue;
          if (typeof record.width !== "number" || typeof record.height !== "number") continue;
          return { width: record.width, height: record.height };
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Turns retrieval indexing off for this attach's uploads, returning the step that stops it. Without CDP
   * the processing call goes out unchanged, and the upload waits on indexing as the page itself would.
   */
  private async rewriteProcessing(context: BrowserContext, page: Page): Promise<() => Promise<void>> {
    const unchanged = async (): Promise<void> => undefined;
    if (typeof context.newCDPSession !== "function") return unchanged;
    let cdp: CDPSession | undefined;
    try {
      cdp = await context.newCDPSession(page);
      return await rewriteUploadProcessing(cdp);
    } catch (error) {
      await cdp?.detach().catch(() => undefined);
      this.logger?.log({
        level: "warn",
        message: "chatgpt.attach could not turn off retrieval indexing",
        fields: { reason: error instanceof Error ? error.message.split("\n")[0] : String(error) },
      });
      return unchanged;
    }
  }

  /**
   * Opens the CDP tap a turn's body is read through, or `undefined` when CDP is unavailable.
   *
   * Opened before the send, like `captureTurn`, because the stream starts before the keystroke returns.
   */
  private async openStreamTap(
    context: BrowserContext,
    page: Page,
    timeoutMs: number,
  ): Promise<TurnStreamTap | undefined> {
    if (typeof context.newCDPSession !== "function") return undefined;
    try {
      return await tapTurnStream(await context.newCDPSession(page), timeoutMs);
    } catch (error) {
      this.logger?.log({
        level: "warn",
        message: "chatgpt.stream tap could not attach",
        fields: { reason: error instanceof Error ? error.message.split("\n")[0] : String(error) },
      });
      return undefined;
    }
  }

  /** The turn's verbatim stream body: from the tap when it saw the request, else from Playwright. */
  private async readTurnBody(tap: TurnStreamTap | undefined, response: Response): Promise<string> {
    return measureAction("chatgpt.stream", this.logger, async () => {
      try {
        return (await tap?.body()) ?? (await response.text());
      } finally {
        await tap?.detach();
      }
    });
  }

  /**
   * Watches for the conversation POST, ignoring the `prepare` and `init` calls that surround it.
   *
   * `requested` turns true as soon as the request leaves the page, which is the submit check's proof that
   * the turn was accepted, long before its response arrives. `cancel` drops the listeners and the timer
   * for a turn that failed before it was sent, so its timeout cannot reject later with no one listening.
   */
  private captureTurn(context: BrowserContext, timeoutMs: number): TurnCapture {
    let requested = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isTurn = (request: Request, url: string): boolean => {
      if (request.method() !== "POST") return false;
      try {
        return new URL(url).pathname === conversationPath;
      } catch {
        return false;
      }
    };
    const onRequest = (request: Request): void => {
      if (isTurn(request, request.url())) requested = true;
    };
    let onResponse: ((response: Response) => void) | undefined;
    const stop = (): void => {
      clearTimeout(timer);
      context.off("request", onRequest);
      if (onResponse) context.off("response", onResponse);
    };
    const turn = new Promise<{ request: Request; response: Response }>((resolve, reject) => {
      timer = setTimeout(() => {
        stop();
        reject(new Error(`ChatGPT did not answer within ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      onResponse = (response: Response): void => {
        const request = response.request();
        if (!isTurn(request, response.url())) return;
        requested = true;
        stop();
        resolve({ request, response });
      };
      context.on("request", onRequest);
      context.on("response", onResponse);
    });
    // Awaited only once the prompt is submitted. A timeout that fires while the composer is still being
    // driven, as a slow upload can make it, must fail that step rather than crash the daemon unhandled.
    turn.catch(() => undefined);
    return { turn, requested: () => requested, cancel: stop };
  }

  /**
   * Submits the typed prompt and proves the submit happened, rather than leaving the turn to time out.
   *
   * Pressing Enter alone is not enough. A prompt's own text can leave an `@` mention suggestion holding
   * the Enter: the turn then sits for its full timeout with the prompt still in the composer, and nothing
   * says why. So each attempt is followed by a check — the conversation request left the
   * page, or the composer emptied, which ChatGPT does the moment it accepts a message — and a later
   * attempt runs only when the prompt is demonstrably still sitting there unsent, so a slow but accepted
   * submit is never sent twice. When every attempt fails the turn fails at once with that fact.
   *
   * Directly before each attempt the composer is read back and compared with the prompt, because an attempt
   * can change it: an Enter taken by an open suggestion list puts a list entry into the prompt. Text that
   * differs is not sent, nor is a prompt with a file it should not carry, nor anything once the turn's time
   * has passed.
   */
  private async submitPrompt(
    page: Page,
    prompt: string,
    files: number,
    capture: TurnCapture,
    deadline: number,
  ): Promise<void> {
    await measureAction("chatgpt.submit", this.logger, async () => {
      const composer = visibleComposer(page);
      const before = await this.composerState(page);
      this.logger?.log({ level: "info", message: "chatgpt.submit composer", fields: { ...before } });
      for (const [index, method] of submitMethods.entries()) {
        const shown = await this.composerText(composer);
        // Taken after the last check stopped looking: it was sent, so neither send it again nor deny it.
        // By `innerText`, because `composerText` skips a pill, and a pill left in the composer was not sent.
        if (index > 0) {
          const left = await composer.innerText({ timeout: submitPollMs }).catch(() => undefined);
          if (capture.requested() || left?.trim() === "") return;
        }
        if (Date.now() >= deadline) {
          throw await this.refusal(
            page,
            index > 0
              ? "The turn's timeout passed without a sign that ChatGPT took the prompt"
              : "The turn's timeout passed before the prompt could be sent",
            "Rerun with a longer --timeout.",
          );
        }
        const tiles = await page.locator(attachmentTileSelector).count();
        const mismatch =
          shown === undefined
            ? "its text could not be read back"
            : tiles === files
              ? composerMismatch(prompt, shown)
              : `it held ${tiles} files where the prompt has ${files}`;
        if (mismatch !== undefined) {
          throw await this.refusal(
            page,
            `ChatGPT's composer did not take the prompt as given: ${mismatch}`,
            "Rerun the prompt; if it keeps happening, the ChatGPT page has changed.",
          );
        }
        let failure: string | undefined;
        this.submitAttempted = true;
        try {
          await this.runSubmit(page, composer, method, deadline);
        } catch (error) {
          failure = error instanceof Error ? error.message.split("\n")[0] : String(error);
        }
        const evidence = await this.awaitSubmitted(page, composer, capture);
        const fields: LogFields = { attempt: index + 1, method, evidence: evidence ?? "none" };
        if (failure !== undefined) fields.failure = failure;
        if (evidence !== undefined) {
          this.logger?.log({ level: "info", message: "chatgpt.submit accepted", fields });
          return;
        }
        this.logger?.log({
          level: "warn",
          message: "chatgpt.submit not accepted",
          fields: { ...fields, ...(await this.composerState(page)) },
        });
      }
      this.logger?.log({
        level: "error",
        message: "chatgpt.submit refused",
        fields: { attempts: submitMethods.length },
      });
      throw new Error(submitRefusedMessage);
    });
  }

  /** Performs one submit attempt. A throw is an attempt that did not happen, logged and then checked anyway. */
  private async runSubmit(page: Page, composer: Locator, method: SubmitMethod, deadline: number): Promise<void> {
    // At least 1, because 0 would wait without a limit.
    const timeout = Math.max(1, Math.min(sendClickTimeoutMs, deadline - Date.now()));
    switch (method) {
      case "send-button":
      case "send-button-retry":
        await page.locator(sendButtonSelectors).filter({ visible: true }).first().click({ timeout });
        return;
      case "escape-enter":
        await page.keyboard.press("Escape");
        // Focused rather than clicked: a click moves the caret, and a caret placed back inside a mention
        // reopens the very popup Escape just closed.
        await composer.focus({ timeout });
        await page.keyboard.press("Enter");
        return;
      case "control-enter":
        await composer.focus({ timeout });
        await page.keyboard.press("ControlOrMeta+Enter");
        return;
    }
  }

  /**
   * Waits for proof that the turn left the page, naming which proof arrived, or `undefined` when none did.
   *
   * An emptied composer counts as well as the request itself, because the request event can trail the
   * click by more than a poll and an accepted prompt must never be submitted a second time.
   */
  private async awaitSubmitted(
    page: Page,
    composer: Locator,
    capture: TurnCapture,
  ): Promise<"request" | "composer-empty" | undefined> {
    // Counted in polls on the page's clock rather than against `Date.now()`, so the window is the same
    // number of looks whether the page is real or a fake whose waits return at once.
    for (let waited = 0; ; waited += submitPollMs) {
      if (capture.requested()) return "request";
      const text = await composer.innerText({ timeout: submitPollMs }).catch(() => undefined);
      if (text !== undefined && text.trim() === "") return "composer-empty";
      if (waited >= submitVerifyMs) return undefined;
      await page.waitForTimeout(submitPollMs);
    }
  }

  /**
   * Reads the send control, the composer, and any open popup, for the submit log.
   *
   * Never fatal and never content: the prompt's length is recorded, not its text, and a page that cannot
   * be read mid-render reports what it could not see rather than failing the turn over a log line.
   */
  private async composerState(page: Page): Promise<ComposerState> {
    try {
      return await page.evaluate(
        (selectors: { send: string; composer: string; popups: string }): ComposerState => {
          const visible = (element: Element): boolean => {
            const box = element.getBoundingClientRect();
            return box.width > 0 && box.height > 0;
          };
          // The first visible match, as the locators read it, so the log describes the composer typed into.
          const button = Array.from(document.querySelectorAll(selectors.send)).find(visible) ?? null;
          const composer = Array.from(document.querySelectorAll(selectors.composer)).find(visible) ?? null;
          const disabled =
            button instanceof HTMLButtonElement
              ? button.disabled || button.getAttribute("aria-disabled") === "true"
              : button?.getAttribute("aria-disabled") === "true";
          const popups = Array.from(document.querySelectorAll(selectors.popups))
            .filter(visible)
            .map((popup) => popup.getAttribute("role") ?? popup.getAttribute("data-testid") ?? "popper");
          return {
            sendButton: button === null ? "missing" : disabled ? "disabled" : "enabled",
            composerChars: composer?.textContent?.length ?? -1,
            popups: popups.length === 0 ? "none" : popups.join(","),
            focused: composer !== null && composer.contains(document.activeElement),
          };
        },
        { send: sendButtonSelectors, composer: composerSelectors, popups: composerPopupSelectors },
      );
    } catch {
      return { sendButton: "missing", composerChars: -1, popups: "unknown", focused: false };
    }
  }

  /** Reads the outgoing body to prove what was actually asked, rather than what was intended. */
  private readRequest(request: Request): {
    searchRequested: boolean;
    imageRequested: boolean;
    prompt: string;
    conversation?: string;
    attachments: string[];
  } {
    let body: unknown;
    try {
      body = JSON.parse(request.postData() ?? "{}");
    } catch {
      return { searchRequested: false, imageRequested: false, prompt: "", attachments: [] };
    }
    const envelope = body as {
      conversation_id?: unknown;
      messages?: unknown[];
    };
    const message = envelope.messages?.[0] as
      | {
          content?: { parts?: unknown[] };
          metadata?: {
            system_hints?: unknown[];
            serialization_metadata?: { custom_symbol_offsets?: { startIndex?: number; endIndex?: number }[] };
          };
        }
      | undefined;
    // The switch is message-level. The top-level `system_hints` stays empty even with search on, so
    // reading it instead would report every searched turn as unsearched.
    const hints = message?.metadata?.system_hints ?? [];
    const part = typeof message?.content?.parts?.[0] === "string" ? message.content.parts[0] : "";
    const offsets = message?.metadata?.serialization_metadata?.custom_symbol_offsets ?? [];
    // Measured present only on a turn typed into `/c/<id>`; a turn from `/` carries no such field.
    const conversation = typeof envelope.conversation_id === "string" ? envelope.conversation_id : undefined;
    // The Create image tool's own hint, measured at both the message and the top level. Asserted
    // rather than assumed: a tool that was not selected yields an ordinary text answer, and reporting
    // that as a failed image beats reporting it as no image at all.
    const imageRequested = hints.includes("picture_v2");
    return {
      searchRequested: hints.includes("search"),
      imageRequested,
      prompt: stripPillPrefix(part, offsets, imageRequested),
      conversation,
      attachments: sentAttachments(body),
    };
  }

  /**
   * Turns on web search through the composer's tools menu.
   *
   * The onboarding suggestion chips also offer "Search the web", but each carries a "Dismiss" button and
   * disappears once used, so they are not a control surface an unattended daemon can rely on.
   */
  private async enableWebSearch(page: Page): Promise<void> {
    await measureAction("chatgpt.tools", this.logger, async () => {
      await clickFirst([
        {
          name: 'role=button[name="Add files and more"]',
          locator: () => page.getByRole("button", { name: "Add files and more" }),
        },
        { name: 'button[aria-label*="Add files"]', locator: () => page.locator('button[aria-label*="Add files"]') },
      ]);
      const matched = await clickToolMenuItem(page, "Web search");
      this.logger?.log({ level: "trace", message: "chatgpt.search control", fields: { selector: matched } });
    });
  }

  /**
   * Uploads the files through the composer's own file chooser and waits until each one is ready to send.
   *
   * Through the chooser rather than a hidden `input[type=file]`, so the upload takes the path a person's
   * does. A file is ready when ChatGPT's `process_upload_stream` call for it has finished, which it makes
   * once per file after the bytes are stored, and its tile sits in the composer; sending before then was
   * the failure this exists to prevent, since the composer sends a still-uploading file's prompt without it.
   */
  private async attachFiles(
    context: BrowserContext,
    page: Page,
    files: readonly ChatGptFilePayload[],
    deadline: number,
  ): Promise<void> {
    await measureAction(`chatgpt.attach ${files.length}`, this.logger, async () => {
      const uploads = { started: 0, processed: 0, failures: [] as string[] };
      const answered = new WeakSet<Request>();
      const onRequest = (request: Request): void => {
        if (request.method() === "POST" && new URL(request.url()).pathname === uploadRegisterPath) uploads.started++;
      };
      const onResponse = (response: Response): void => {
        const request = response.request();
        const url = new URL(request.url());
        if (!isUploadStep(url)) return;
        if (response.ok()) answered.add(request);
        else uploads.failures.push(`${request.method()} ${url.pathname} answered ${response.status()}`);
      };
      const onFinished = (request: Request): void => {
        if (new URL(request.url()).pathname === uploadProcessedPath && answered.has(request)) uploads.processed++;
      };
      const onFailed = (request: Request): void => {
        const url = new URL(request.url());
        if (!isUploadStep(url)) return;
        // The page cancels its own read of the processing stream once the file is ready, measured about
        // two seconds after a 200, so an abort that follows a 200 is the upload finishing, not failing.
        if (url.pathname === uploadProcessedPath && answered.has(request)) {
          uploads.processed++;
          return;
        }
        uploads.failures.push(
          `${request.method()} ${url.pathname} failed: ${request.failure()?.errorText ?? "unknown"}`,
        );
      };
      const release = await this.rewriteProcessing(context, page);
      page.on("request", onRequest);
      page.on("response", onResponse);
      page.on("requestfinished", onFinished);
      page.on("requestfailed", onFailed);
      try {
        const chooser = page.waitForEvent("filechooser", { timeout: attachChooserTimeoutMs });
        // Awaited only after the menu click below; a rejection while that click waits must not go unhandled.
        chooser.catch(() => undefined);
        await clickFirst([
          {
            name: 'role=button[name="Add files and more"]',
            locator: () => page.getByRole("button", { name: "Add files and more" }).filter({ visible: true }),
          },
          {
            name: 'button[aria-label*="Add files"]',
            locator: () => page.locator('button[aria-label*="Add files"]').filter({ visible: true }),
          },
        ]);
        const matched = await clickToolMenuItem(page, attachMenuLabel);
        this.logger?.log({ level: "trace", message: "chatgpt.attach control", fields: { selector: matched } });
        const fileChooser = await chooser.catch(() => {
          throw new Error(
            `The composer's "${attachMenuLabel}" entry opened no file chooser. ` +
              "Rerun with --debug and check the ChatGPT window.",
          );
        });
        await fileChooser.setFiles(
          files.map((file) => ({
            name: file.name,
            mimeType: file.mimeType ?? "application/octet-stream",
            buffer: Buffer.from(file.data, "base64"),
          })),
        );
        const chosenAt = Date.now();
        for (;;) {
          if (uploads.failures.length > 0) {
            throw new Error(`ChatGPT refused the upload: ${uploads.failures.join("; ")}`);
          }
          if (uploads.started === 0 && Date.now() - chosenAt >= attachStartTimeoutMs) {
            throw new Error(
              "ChatGPT started no upload for the chosen files. Rerun with --debug to see the ChatGPT window.",
            );
          }
          const tiles = await this.attachmentTiles(page, files);
          if (uploads.processed >= files.length && tiles === files.length) {
            this.logger?.log({ level: "info", message: "chatgpt.attach ready", fields: { files: files.length } });
            return;
          }
          if (Date.now() >= deadline) {
            throw await this.refusal(
              page,
              `ChatGPT finished uploading ${Math.min(uploads.processed, files.length)} of ${files.length} files ` +
                "before the timeout",
              "Rerun with a longer --timeout, or with --debug to see the ChatGPT window.",
            );
          }
          await page.waitForTimeout(attachPollMs);
        }
      } finally {
        page.off("request", onRequest);
        page.off("response", onResponse);
        page.off("requestfinished", onFinished);
        page.off("requestfailed", onFailed);
        await release();
      }
    });
  }

  /** Counts the requested files that show a tile in the composer, each named by its remove button. */
  private async attachmentTiles(page: Page, files: readonly ChatGptFilePayload[]): Promise<number> {
    const labels = await page
      .locator(attachmentTileSelector)
      .evaluateAll((nodes) => nodes.map((node) => (node.getAttribute("aria-label") ?? "").slice("Remove ".length)))
      .catch(() => [] as string[]);
    return files.filter((file) => labels.some((label) => attachmentNameMatches(file.name, label))).length;
  }

  /**
   * Discards whatever unsent draft the composer is holding.
   *
   * Measured against the live site, and only visible because `ask` checks the prompt ChatGPT recorded: the
   * composer persists a draft across navigations and daemon restarts, so a turn interrupted mid-typing
   * left its partial text behind and the next prompt was appended to it — asking both questions at once.
   *
   * `ControlOrMeta` is Playwright's smart modifier and resolves to Meta on macOS, so the select-all is
   * not platform-specific. Backspace with nothing selected is a no-op, so an empty composer pays nothing.
   *
   * Repeated until the composer reads empty, because a select-all with the caret in a code block selects
   * that block alone. Throws when text or a file stays, since the next prompt would be sent with it.
   */
  private async clearComposer(page: Page): Promise<void> {
    await measureAction("chatgpt.clear", this.logger, async () => {
      const composer = await this.focusComposer(page, "clear");
      let left: string | undefined;
      for (let round = 0; round < composerClearRounds && left !== ""; round++) {
        await page.keyboard.press("ControlOrMeta+A");
        await page.keyboard.press("Backspace");
        left = await this.composerText(composer);
      }
      const tiles = await this.discardAttachments(page);
      if (left === "" && tiles === 0) return;
      this.logger?.log({
        level: "warn",
        message: "chatgpt.clear incomplete",
        fields: { composerChars: left?.length ?? -1, tiles },
      });
      throw new MiniEdithError(
        "UPSTREAM_ERROR",
        "ChatGPT's composer still holds an earlier draft or file that could not be removed, so nothing was sent. " +
          `Rerun the prompt; if it keeps happening, the ChatGPT page has changed. ${this.daemonLogHint()}`,
      );
    });
  }

  /**
   * Clears the composer and builds the error for a turn mini-edith gives up on, saying whether the clear worked.
   *
   * Once a submit has been attempted, the page may still act on it after the last look, so the error then
   * neither says that nothing was sent nor advises a rerun; `markingSent` adds what is known.
   */
  private async refusal(page: Page, reason: string, advice: string): Promise<MiniEdithError> {
    this.logger?.log({ level: "error", message: "chatgpt.submit withheld", fields: { reason } });
    const [joint, cleared] = await this.clearComposer(page).then(
      () => ["and", "the composer was cleared"],
      () => ["but", "the composer could not be cleared"],
    );
    const outcome = this.submitAttempted
      ? `${cleared.replace("the", "The")}.`
      : `Nothing was sent, ${joint} ${cleared}. ${advice}`;
    return new MiniEdithError("UPSTREAM_ERROR", `${reason}. ${outcome} ${this.daemonLogHint()}`);
  }

  /** Reads what the visible composer holds, or `undefined` when it cannot be read. */
  private async composerText(composer: Locator): Promise<string | undefined> {
    return composer.evaluate(readComposerText, undefined, { timeout: composerClickAttemptMs }).catch(() => undefined);
  }

  /**
   * Removes attachment tiles an earlier turn left in the composer, and returns how many stay.
   *
   * Measured after an upload that timed out: its tiles stayed in the composer, which keeps them like a
   * draft, and the next prompt would have carried them. Each tile's remove button only takes pointer
   * events while the tile is hovered, so the click is dispatched to it rather than performed at its
   * coordinates, where it would land on the tile and open its preview instead.
   */
  private async discardAttachments(page: Page): Promise<number> {
    const remove = page.locator(attachmentTileSelector);
    let removed = 0;
    for (let attempt = 0; attempt < maxDiscardedAttachments; attempt++) {
      if ((await remove.count().catch(() => 0)) === 0) break;
      await remove.first().dispatchEvent("click");
      removed++;
      await page.waitForTimeout(attachPollMs);
    }
    if (removed > 0) {
      this.logger?.log({ level: "warn", message: "chatgpt.attach discarded", fields: { tiles: removed } });
    }
    return remove.count();
  }

  /**
   * Focuses the visible composer, failing with what went wrong rather than Playwright's bare timeout.
   *
   * To type it is clicked, as a person would. To clear it is only focused: a long draft grows the composer
   * until the page's headline covers its centre, and a click then never lands, so a draft of 50,000
   * characters could not be removed and every later turn failed on it.
   *
   * In short attempts, because a Playwright click resolves its locator once and then waits on that
   * element until it detaches. Measured on Nov 20 2026: choosing Create image swaps the composer, and
   * the outgoing editor stays attached at 0x0 after the visible filter has already picked it, so one
   * long click waited out its whole timeout on "element is not visible" beside a usable composer. Each
   * attempt resolves again and finds the one now on screen.
   */
  private async focusComposer(page: Page, step: "clear" | "type"): Promise<Locator> {
    const composer = visibleComposer(page);
    let failure: unknown;
    for (let attempt = 0; attempt < composerClickAttempts; attempt++) {
      try {
        if (step === "clear") await composer.focus({ timeout: composerClickAttemptMs });
        else await composer.click({ timeout: composerClickAttemptMs });
        return composer;
      } catch (error) {
        failure = error;
      }
    }
    const candidates = await this.composerCandidates(page);
    this.logger?.log({
      level: "error",
      message: "chatgpt.composer missing",
      fields: { step, reason: firstLine(failure), lastCall: lastCallLine(failure), candidates },
    });
    throw new Error(
      `ChatGPT showed no visible composer to ${step === "clear" ? "clear" : "type the prompt into"} ` +
        `within ${(composerClickAttempts * composerClickAttemptMs) / 1000}s, so the prompt was not sent. ` +
        `Rerun the prompt; if it keeps happening, the ChatGPT page has changed. ${this.daemonLogHint()}`,
      { cause: failure },
    );
  }

  /**
   * Describes every element the composer selectors match, for the log of a composer that could not be
   * clicked: tag, id, accessible name, size, and whether something else covers its centre. Never content.
   */
  private async composerCandidates(page: Page): Promise<string> {
    try {
      return await page.evaluate((selectors: string): string => {
        const described = Array.from(document.querySelectorAll(selectors)).map((element) => {
          const box = element.getBoundingClientRect();
          const centre = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
          const covered = box.width > 0 && centre !== null && !element.contains(centre) ? "covered" : "clear";
          const name = element.getAttribute("aria-label") ?? "-";
          return `${element.tagName.toLowerCase()}#${element.id || "-"}[${name}] ${Math.round(box.width)}x${Math.round(box.height)} ${covered}`;
        });
        return described.length === 0 ? "none" : described.join("; ");
      }, composerSelectors);
    } catch {
      return "unreadable";
    }
  }

  /** Where a failed turn's detail lives: the daemon's log, since the client's `--debug` never sees it. */
  private daemonLogHint(): string {
    return `The daemon's log is ${join(this.config.dataRoot, chatgptLogName)}.`;
  }

  /**
   * Puts the prompt into the composer; `submitPrompt` proves the composer holds all of it before it is sent.
   *
   * Pasted rather than typed key by key. Typing took 12 ms a character, which let time and focus decide what
   * arrived: a line of a few thousand characters ran into Playwright's 30 s limit, and whatever was typed
   * while something else held the focus was lost without an error. A paste presses no Enter, so a line break
   * cannot send the prompt, and it is the one input ChatGPT sends on exactly as given. Text from
   * `keyboard.insertText` looks the same in the composer, but one URL in it made the page escape the
   * prompt's Markdown and code.
   */
  private async enterPrompt(page: Page, prompt: string): Promise<void> {
    await measureAction("chatgpt.type", this.logger, async () => {
      const composer = await this.focusComposer(page, "type");
      const pieces = splitPromptLines(prompt).join("\n").match(promptPieces) ?? [];
      await composer.evaluate(pasteIntoComposer, [...pieces], { timeout: composerClickAttemptMs });
    });
  }

  /**
   * Calls `/backend-api/` from inside the page, with the bearer token the app holds in memory.
   *
   * Run in the page rather than through `context.request`, because that backend authenticates with a
   * token held in JavaScript and not with a cookie a transport could replay. This is the one place that
   * token is read: three copies of the dance would be three places to fix when the session endpoint
   * moves. The response body is returned parsed, so no caller of this class has to know a ChatGPT JSON
   * shape — that knowledge belongs to `src/services/chatgpt/transcript.ts`, which is testable without
   * a browser.
   */
  private async apiFetch(action: string, path: string, init?: { method: string; body: unknown }): Promise<unknown> {
    const page = this.requirePage();
    return measureAction(action, this.logger, () =>
      page.evaluate(
        async (call: { path: string; method?: string; body?: unknown }) => {
          const session = (await fetch("/api/auth/session").then((response) => response.json())) as {
            accessToken?: string;
          };
          if (!session.accessToken) throw new Error("The ChatGPT page holds no access token.");
          const headers: Record<string, string> = { Authorization: `Bearer ${session.accessToken}` };
          if (call.body !== undefined) headers["Content-Type"] = "application/json";
          const response = await fetch(call.path, {
            method: call.method ?? "GET",
            headers,
            body: call.body === undefined ? undefined : JSON.stringify(call.body),
          });
          if (!response.ok) throw new Error(`ChatGPT answered ${response.status} for ${call.path}`);
          return response.json() as Promise<unknown>;
        },
        { path, method: init?.method, body: init?.body },
      ),
    );
  }

  /**
   * Archives a conversation so repeated prompting does not fill the sidebar.
   *
   * Reports failure as `false` rather than throwing, because the caller already holds the answer and
   * losing the archive costs only sidebar tidiness.
   */
  async archive(conversationId: string): Promise<boolean> {
    try {
      await this.apiFetch("chatgpt.archive", `/backend-api/conversation/${conversationId}`, {
        method: "PATCH",
        body: { is_archived: true },
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The most recently updated conversations, newest first.
   *
   * `mapping` and `current_node` were measured present but null in list form, so this cannot substitute
   * for `fetchConversation`; it exists to name a thread, not to read one.
   */
  async listConversations(limit: number, offset: number): Promise<unknown> {
    await this.settled();
    return this.apiFetch("chatgpt.list", `/backend-api/conversations?offset=${offset}&limit=${limit}&order=updated`);
  }

  /** One conversation's stored message tree, for the pure reader to walk. */
  async fetchConversation(conversationId: string): Promise<unknown> {
    await this.settled();
    return this.apiFetch("chatgpt.read", `/backend-api/conversation/${conversationId}`);
  }

  /**
   * Positions the page for the next turn: a fresh conversation with no argument, or an existing one named
   * by `conversation`.
   *
   * A `/c/<id>` navigation for a dead, foreign, or malformed id does not 404 and does not keep the
   * requested URL — it renders the composer on `/c/<id>` at `domcontentloaded` and only redirects to `/`
   * once the app's own client-side fetch for that conversation resolves, which was measured to take
   * several seconds. The composer is visible throughout, so its presence proves nothing. Waiting for the
   * navigation to settle before reading `page.url()` is therefore load-bearing, not a nicety: checking
   * immediately after `goto` resolves would let a bogus id pass. This runs before `enterPrompt` is
   * reachable from `ask`, so a prompt is never sent into a conversation that failed to load.
   */
  async open(conversation?: string): Promise<void> {
    const target = conversation ? `${chatgptOrigin}/c/${conversation}` : `${chatgptOrigin}/`;
    await measureAction("chatgpt.open", this.logger, async () => {
      await this.requirePage().goto(target, { waitUntil: "domcontentloaded" });
      // Before the network-idle wait: an interstitial keeps re-polling Cloudflare, so waiting it out
      // first spent the whole budget on a page that was never going to become ChatGPT.
      await this.passChallenge(target);
      // Read again rather than kept: passing the check replaces the window, and with it the page.
      const page = this.requirePage();
      // Best-effort: a network that never idles should not turn a real success into a timeout failure,
      // and the URL assertion right after is what actually guards the send.
      await page.waitForLoadState("networkidle", { timeout: composerTimeoutMs }).catch(() => undefined);
      if (conversation && !page.url().includes(`/c/${conversation}`)) {
        throw new Error(
          `ChatGPT did not land on conversation ${conversation}; it is likely deleted or unreachable. ` +
            `Rerun without --continue to start a new conversation.`,
        );
      }
    });
  }

  async close(): Promise<void> {
    const context = this.context;
    if (!context) {
      await this.held?.release();
      this.held = undefined;
      return;
    }
    // Claimed before the close is requested, so the `close` handler can tell this from a human closing
    // the window even if Playwright emits the event before `close()` resolves.
    this.deliberateClose = context;
    await measureAction("chatgpt.close", this.logger, () => context.close());
    await this.held?.release();
    this.held = undefined;
  }

  private requirePage(): Page {
    if (!this.page) throw new Error(noBrowserMessage);
    return this.page;
  }

  private requireContext(): BrowserContext {
    if (!this.context) throw new Error(noBrowserMessage);
    return this.context;
  }
}
