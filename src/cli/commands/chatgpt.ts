import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import type { ClearanceOutcome } from "@/browser/chatgpt-clearance.ts";
import { ChatGptBrowser } from "@/browser/chatgpt.ts";
import { dataDirectoryMode } from "@/core/data-root.ts";
import type { Config } from "@/core/config.ts";
import { requireConfirmation } from "@/core/errors.ts";
import {
  chatgptImportTarget,
  chromiumBrowserNames,
  chromiumImportSupported,
  listChromiumProfiles,
  readImportableCookies,
  resolveChromiumProfile,
  sessionCookieNames,
  unsupportedPlatformMessage,
} from "@/core/session/chromium-profile.ts";
import { profileLockDirectory } from "@/core/session/lock.ts";
import { formatImages, formatSources } from "@/services/chatgpt/citations.ts";
import { isFinalJobState, JobStore, maxJobListLimit } from "@/services/assistant/jobs.ts";
import { settledReply } from "@/services/assistant/wait.ts";
import {
  cancelChatGptJob,
  listChatGptJobs,
  readChatGptJob,
  requestChatGpt,
  submitChatGptJob,
  waitForChatGptJob,
} from "@/services/chatgpt/client.ts";
import { ChatGptDaemon } from "@/services/chatgpt/daemon.ts";
import { daemonLogName, startBackgroundDaemon, stopHeldDaemon, type DaemonState } from "@/services/chatgpt/launcher.ts";
import { daemonLogger } from "@/services/chatgpt/log.ts";
import {
  maxFileBytes,
  maxFiles,
  maxTotalFileBytes,
  conversationIdOf,
  parseSessionName,
  protocolVersion,
  type ChatGptFilePayload,
  type ChatGptJob,
  type ChatGptReply,
  type JobReply,
  type PromptReply,
  type StoredImageReply,
} from "@/services/chatgpt/protocol.ts";
import { ChatGptSessionStore } from "@/services/chatgpt/sessions.ts";
import { formatTranscript } from "@/services/chatgpt/transcript.ts";
import {
  integerOption,
  repeatedOption,
  requiredOption,
  strictStringOption,
  validateOptions,
  type ParsedArgs,
} from "@/cli/args.ts";
import { checkImageDirectory, saveImages, type SavedImage } from "@/cli/chatgpt-images.ts";
import { refuseExistingFile } from "@/cli/files.ts";
import {
  asyncFlag,
  blockingWaitGraceMs,
  defaultJobListLimit,
  jobIdArgument,
  jobListColumns,
  jobRow,
  pendingOutcome,
  submittedOutcome,
  waitSeconds,
  waitTimedOut,
} from "@/cli/jobs.ts";
import {
  handled,
  output,
  type CommandDefinition,
  type CommandOutcome,
  type ToolContext,
  type ToolDefinition,
} from "@/cli/types.ts";

/**
 * ChatGPT is reached by driving its web app in a held, headed browser rather than through a transport,
 * so this area has a daemon that owns the session and three thin clients that talk to it. Decision 011
 * records why.
 */

const maxTimeoutSeconds = 3_600;
const defaultTimeoutSeconds = 300;
const maxListLimit = 100;
const defaultListLimit = 20;

/** Rejects a value on a flag that means only itself. */
function booleanFlag(args: ParsedArgs, name: string, label: string): boolean {
  const value = args.options[name];
  if (value !== undefined && value !== true) throw new Error(`${label} --${name} accepts no value`);
  return value === true;
}

function timeoutMs(args: ParsedArgs): number {
  return integerOption(args, "timeout", defaultTimeoutSeconds, maxTimeoutSeconds) * 1_000;
}

/**
 * `--continue` alone means "the daemon's last conversation"; `--continue=<id>` names one explicitly.
 * `--continue=` is rejected here rather than reaching the daemon as an empty string.
 */
function followOption(args: ParsedArgs): true | string | undefined {
  const value = args.options.continue;
  if (value === undefined) return undefined;
  if (value === true) return true;
  if (typeof value !== "string" || value.length === 0) throw new Error("--continue requires a value");
  return conversationIdOf(value);
}

/**
 * Reads `--session <name>`, validating it here as well as in the daemon.
 *
 * Checked before a socket is opened, because the mistake this catches is a forgotten name — where the
 * prompt text itself became the session name — and refusing that locally means the prompt is never sent
 * anywhere at all. `undefined` is left as `undefined` rather than defaulted, because the daemon
 * distinguishes "no session named" from "the default session named" when deciding whether to continue.
 */
function sessionOption(args: ParsedArgs): string | undefined {
  const value = args.options.session;
  if (value === undefined) return undefined;
  if (value === true) throw new Error("--session requires a name");
  return parseSessionName(value);
}

const serve: CommandDefinition = {
  usage: "mini-edith chatgpt serve [--foreground]",
  authentication: true,
  output: false,
  async execute({ config, writeLine, logger: debugLogger }, args) {
    validateOptions(args, ["foreground"]);
    if (args.positionals.length > 0) throw new Error("ChatGPT serve accepts no arguments");
    // Background is the default because the session is meant to outlive the shell that started it.
    // `--foreground` is the branch that owns the browser, and it is what the detached child runs.
    if (!booleanFlag(args, "foreground", "ChatGPT serve")) return startInBackground(config, writeLine);

    // What this branch prints is `chatgpt.log`, so the daemon's own records land there without --debug.
    const logger = daemonLogger(writeLine, debugLogger);
    const browser = new ChatGptBrowser(config, logger);
    // Off-screen: a real headed Chrome, positioned outside every display. Headless is refused by
    // Cloudflare on this origin even with a valid session, and the only way around that is to forge
    // the browser's identity, which decision 011 declines to do.
    await browser.start();

    // The socket is bound before sign-in is awaited, so `status` and `stop` answer during the wait. A
    // prompt arriving early is refused by `ask` with the sign-in instruction rather than left hanging.
    const daemon = new ChatGptDaemon({
      socketPath: config.chatgptSocket,
      session: browser,
      sessions: new ChatGptSessionStore({ path: config.chatgptSessions, logger }),
      jobs: new JobStore({ directory: config.chatgptJobs, area: "chatgpt", logger }),
      logger,
    });
    // The daemon must not outlive the browser it exists to hold. Without this a closed window would leave a
    // reachable socket answering for a session that is gone: `serve` would report "already running" and
    // `status` a signed-out account, while every prompt failed.
    browser.onWindowLost(() => {
      writeLine("The ChatGPT browser window was closed. Stopping the session.");
      daemon.stop();
    });
    // Covers the window closing between the launch above and the listener being registered.
    if (!(await browser.started())) daemon.stop();
    await daemon.listen();
    writeLine(`ChatGPT is listening on ${config.chatgptSocket}`);
    if (await browser.hasAccountSession()) {
      // The cookie only says a session exists; the chat page loading is what makes it ready. Reported
      // without awaiting, for the same reason as sign-in: a challenge can wait on a human.
      void reportReadiness(browser, writeLine).catch(() => undefined);
    } else {
      writeLine(
        `ChatGPT sign-in needs your input. A browser window has opened; complete sign-in there and mini-edith continues automatically.\nProfile: ${config.chatgptProfile}`,
      );
      // Awaiting this would make the daemon unreachable for as long as the human takes, so the outcome
      // is only reported. Sign-in that never completes leaves a running daemon the user can still stop.
      void completeSignIn(browser, writeLine).catch(() => undefined);
    }
    writeLine('Prompt from another terminal: mini-edith chatgpt prompt "<text>"');
    writeLine("Stop with Ctrl-C, or: mini-edith chatgpt stop");

    // Ctrl-C resolves the same promise a `stop` request does, so both paths run one shutdown that
    // closes the browser and therefore releases the profile lock.
    const onSignal = (): void => daemon.stop();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      await daemon.stopped();
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      await daemon.close();
      await browser.close();
    }
    writeLine("ChatGPT session closed.");
    return handled;
  },
};

/**
 * Shows a real window for sign-in, then hides the session again.
 *
 * The window is only visible while a human is needed. Chromium persists its cookie jar on close, so
 * reopening off-screen picks up the session that was just created.
 */
async function completeSignIn(browser: ChatGptBrowser, writeLine: (message: string) => void): Promise<void> {
  await browser.relaunch(true);
  if (!(await browser.waitForSignIn())) {
    writeLine("ChatGPT sign-in did not complete; prompts will fail until it does.");
    return;
  }
  await browser.relaunch(false);
  writeLine("ChatGPT is signed in and ready.");
}

/** Says "ready" only once the composer is on screen, and names a Cloudflare challenge when one is in the way. */
async function reportReadiness(browser: ChatGptBrowser, writeLine: (message: string) => void): Promise<void> {
  const readiness = await browser.awaitReady();
  if (readiness === "ready") {
    writeLine("ChatGPT is signed in and ready.");
  } else if (readiness === "challenged") {
    writeLine(challengeNotice);
  } else {
    writeLine("ChatGPT has a session cookie, but the chat page did not load. Check: mini-edith chatgpt status");
  }
}

const challengeNotice =
  'ChatGPT is behind a Cloudflare check ("Just a moment...") that did not pass in the browser window mini-edith ' +
  "opened for it. The next prompt opens that window again; complete the check there if it asks for a click. " +
  "Signing in or importing again will not clear it.";

/**
 * For a status snapshot taken just after a start, when the daemon is most likely still lending its
 * profile to the plain window, so the outcome is not known yet.
 */
const clearingNotice =
  'ChatGPT is behind a Cloudflare check ("Just a moment..."). mini-edith is passing it in a browser window that ' +
  "closes by itself within two minutes; complete the check there if it asks for a click. " +
  "Check progress with: mini-edith chatgpt status";

const clearanceNotice =
  "A browser window opens on ChatGPT for up to two minutes to pass its Cloudflare check, then closes by itself.";

/** Why the import's plain window did not leave a clearance behind, each with what happens next. */
const clearanceMissedNotice: Readonly<Record<Exclude<ClearanceOutcome | "failed", "cleared">, string>> = {
  "timed-out":
    "ChatGPT's Cloudflare check did not pass within two minutes. The session will open the window again when it needs it.",
  exited:
    "The browser window closed before ChatGPT's Cloudflare check passed. The session will open it again when it needs it.",
  failed: "The browser window for ChatGPT's Cloudflare check could not be opened; rerun with --debug for the reason.",
};

/** The status fields `startBackgroundDaemon` reads, from a status reply. */
function daemonState(reply: ChatGptReply): DaemonState | undefined {
  return reply.kind === "status"
    ? { signedIn: reply.signedIn, browserOpen: reply.browserOpen, challenged: reply.challenged === true }
    : undefined;
}

/** Starts the daemon detached and reports what its socket says, without holding this terminal. */
async function startInBackground(config: Config, writeLine: (message: string) => void): Promise<CommandOutcome> {
  await mkdir(config.dataRoot, { recursive: true, mode: dataDirectoryMode });
  const logPath = join(config.dataRoot, daemonLogName);
  const started = await startBackgroundDaemon({
    launcherPath: resolve(process.argv[1] ?? ""),
    logPath,
    probe: async () => {
      try {
        const reply = await requestChatGpt(
          { kind: "status", version: protocolVersion },
          { socketPath: config.chatgptSocket },
        );
        return daemonState(reply);
      } catch {
        return undefined;
      }
    },
  });

  if (!started.spawned) {
    writeLine("ChatGPT is already running.");
  } else {
    writeLine(`ChatGPT is running in the background. Log: ${logPath}`);
  }
  // Reported before sign-in, and never as a sign-in problem: a daemon with no window cannot be fixed by
  // signing in, and claiming a window had opened would send a reader looking for one that does not exist.
  if (!started.browserOpen) {
    writeLine(
      "The running ChatGPT session has lost its browser window and cannot answer a prompt. " +
        "Restart it: mini-edith chatgpt stop && mini-edith chatgpt serve",
    );
  } else if (started.challenged) {
    writeLine(started.spawned ? clearingNotice : challengeNotice);
  } else if (!started.signedIn) {
    writeLine(
      started.spawned
        ? `ChatGPT needs you to sign in. A browser window has opened; complete sign-in there and mini-edith continues automatically.\nProfile: ${config.chatgptProfile}`
        : `ChatGPT is running but not signed in. Complete sign-in in its browser window, then rerun this command.\nProfile: ${config.chatgptProfile}`,
    );
  }
  writeLine('Prompt with: mini-edith chatgpt prompt "<text>"');
  writeLine("Stop with: mini-edith chatgpt stop");
  return handled;
}

const mimeTypes: Readonly<Record<string, string>> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".xml": "application/xml",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".html": "text/html",
  ".log": "text/plain",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".py": "text/x-python",
  ".js": "text/javascript",
  ".ts": "text/plain",
  ".go": "text/plain",
  ".java": "text/plain",
  ".sql": "text/plain",
  ".sh": "text/plain",
};

/** The type the file chooser reports for an attachment, from its extension alone. */
export function mimeTypeFor(name: string): string {
  return mimeTypes[extname(name).toLowerCase()] ?? "application/octet-stream";
}

/**
 * Reads `--file` attachments relative to the caller's directory, refusing before the daemon is asked.
 *
 * Read here rather than by the daemon, so a relative path resolves in the caller's directory and the
 * daemon never opens a path. The limits are the protocol's, checked again by the daemon.
 */
export async function readAttachments(cwd: string, paths: readonly string[]): Promise<ChatGptFilePayload[]> {
  if (paths.length > maxFiles) throw new Error(`At most ${maxFiles} files can be attached to one prompt`);
  const files: ChatGptFilePayload[] = [];
  const names = new Set<string>();
  let total = 0;
  for (const path of paths) {
    const absolute = resolve(cwd, path);
    const info = await stat(absolute).catch(() => undefined);
    if (!info?.isFile()) throw new Error(`--file ${path} is not a readable file`);
    if (info.size === 0) throw new Error(`--file ${path} is empty`);
    if (info.size > maxFileBytes) throw new Error(`--file ${path} is larger than ${maxFileBytes / 1024 / 1024} MB`);
    const name = basename(absolute);
    if (names.has(name)) throw new Error(`Two attached files are named ${name}; rename one`);
    names.add(name);
    total += info.size;
    if (total > maxTotalFileBytes) {
      throw new Error(`Attached files are larger than ${maxTotalFileBytes / 1024 / 1024} MB together`);
    }
    files.push({ name, mimeType: mimeTypeFor(name), data: (await readFile(absolute)).toString("base64") });
  }
  return files;
}

const prompt: CommandDefinition = {
  usage:
    'mini-edith chatgpt prompt "<text>" [--file <path>]... [--session <name>] [--new] [--no-search] [--archive] ' +
    "[--continue[=<id>]] [--timeout 300] [--images <dir> [--force]] | --async",
  async execute(context, args) {
    const { config, cwd } = context;
    validateOptions(args, [
      "file",
      "no-search",
      "archive",
      "continue",
      "session",
      "new",
      "timeout",
      "async",
      "images",
      "force",
      "json",
      "columns",
    ]);
    // Checked before the prompt text, because a forgotten name leaves the prompt in `--session` and no
    // positionals at all; reporting the missing prompt first would name the symptom, not the mistake.
    const session = sessionOption(args);
    const text = args.positionals.join(" ").trim();
    if (!text) throw new Error("ChatGPT prompt requires the prompt text");
    const background = asyncFlag(args, "ChatGPT prompt");
    // Search is on by default: an uncited answer from a model with a training cutoff is the thing this
    // command exists to avoid, so opting out has to be deliberate.
    const search = !booleanFlag(args, "no-search", "ChatGPT prompt");
    const archive = booleanFlag(args, "archive", "ChatGPT prompt");
    const follow = followOption(args);
    const fresh = booleanFlag(args, "new", "ChatGPT prompt");
    // Contradictory rather than ambiguous: one asks for the bound thread and the other for a fresh one,
    // and silently letting either win is how a caller loses a thread it meant to continue.
    if (fresh && follow !== undefined) throw new Error("--new and --continue cannot be combined");
    const budget = timeoutMs(args);
    const images = await imagesOptions(context, args, "ChatGPT prompt");
    if (background && images !== undefined) {
      throw new Error(
        "ChatGPT prompt --async saves no images; save them later with: mini-edith chatgpt job <id> --images <dir>",
      );
    }
    const files = await readAttachments(cwd, repeatedOption(args, "file"));

    const client = { socketPath: config.chatgptSocket };
    const submitted = await submitChatGptJob(
      {
        kind: "prompt",
        version: protocolVersion,
        prompt: text,
        search,
        archive,
        follow,
        session,
        fresh: fresh ? true : undefined,
        files: files.length > 0 ? files : undefined,
        timeoutMs: budget,
      },
      client,
    );
    if (background) return submittedOutcome("chatgpt", args, submitted);
    try {
      const job = await waitForChatGptJob(submitted.id, {
        client,
        timeoutMs: budget + blockingWaitGraceMs,
      });
      return await promptOutcome(context, args, job.id, expectPrompt(settledReply("chatgpt", job)), images);
    } catch (error) {
      return waitTimedOut(context, error);
    }
  },
};

interface ImagesOptions {
  readonly dir: string;
  readonly force: boolean;
}

/** `--images <dir> [--force]`, checked before any prompt is spent; `--force` alone means nothing here. */
async function imagesOptions(
  { cwd }: ToolContext,
  args: ParsedArgs,
  command: string,
): Promise<ImagesOptions | undefined> {
  const force = booleanFlag(args, "force", command);
  if (args.options.images === undefined) {
    if (force) throw new Error(`${command} --force needs --images <dir>`);
    return undefined;
  }
  const dir = requiredOption(args, "images");
  await checkImageDirectory(dir, cwd);
  return { dir, force };
}

/**
 * Saves `images` under `options.dir` when asked, marking the command failed if any image could not be
 * written; without `--images` the images pass through as found.
 */
async function savedImages(
  context: ToolContext,
  images: readonly SavedImage[],
  options: ImagesOptions | undefined,
  prefix: string,
): Promise<SavedImage[]> {
  if (options === undefined) return [...images];
  const saved = await saveImages(images, {
    ...options,
    cwd: context.cwd,
    prefix,
    ...(context.logger ? { imageOptions: { logger: context.logger } } : {}),
  });
  if (saved.some((image) => image.error !== undefined)) context.setExitCode(1);
  return saved;
}

function expectPrompt(reply: PromptReply | StoredImageReply): PromptReply {
  if (reply.kind !== "prompt") throw new Error("This job generated an image; write it with: --out <file>");
  return reply;
}

async function promptOutcome(
  context: ToolContext,
  args: ParsedArgs,
  job: string,
  answer: PromptReply,
  imageOptions?: ImagesOptions,
): Promise<CommandOutcome> {
  const images = await savedImages(context, answer.images ?? [], imageOptions, "image-");
  if (args.output === "json") {
    return output({
      job,
      prompt: answer.prompt,
      answer: answer.answer,
      citations: answer.citations,
      images,
      conversationId: answer.conversationId,
      searchRequested: answer.searchRequested,
      archived: answer.archived,
      continued: answer.continued,
      session: answer.session,
      files: answer.files,
      elapsedMs: answer.elapsedMs,
    });
  }
  const blocks = [answer.answer, formatSources(answer.citations), formatImages(images)];
  return output(blocks.filter(Boolean).join("\n\n"));
}

const image: CommandDefinition = {
  usage:
    'mini-edith chatgpt image "<prompt>" --out <file> [--session <name>] [--continue[=<id>]] [--archive] ' +
    "[--force] [--timeout 300] | --async",
  async execute(context, args) {
    const { config } = context;
    validateOptions(args, ["out", "force", "archive", "continue", "session", "timeout", "async", "json", "columns"]);
    // Same order as `prompt`: a forgotten session name leaves the prompt in `--session` and no
    // positionals, so reporting the missing prompt first would name the symptom rather than the mistake.
    const session = sessionOption(args);
    const background = asyncFlag(args, "ChatGPT image");
    // Before the prompt text and before the socket, because generation is spent time: learning that
    // `--out` was missing after forty seconds of drawing is the one failure worth ruling out first.
    // A background job writes nothing here; `mini-edith chatgpt job <id> --out <file>` does.
    if (background && args.options.out !== undefined) {
      throw new Error(
        "ChatGPT image --async writes no file; write it later with: mini-edith chatgpt job <id> --out <file>",
      );
    }
    const out = background ? "" : requiredOption(args, "out");
    const text = args.positionals.join(" ").trim();
    if (!text) throw new Error("ChatGPT image requires the prompt text");
    const archive = booleanFlag(args, "archive", "ChatGPT image");
    const force = booleanFlag(args, "force", "ChatGPT image");
    const follow = followOption(args);
    const budget = timeoutMs(args);
    // Twice on purpose. This one is the useful error — refusing before the generation rather than
    // after — and the one in `writeImage` closes the window between the check and the write.
    if (!background) await refuseExistingFile(out, force);

    const client = { socketPath: config.chatgptSocket };
    const submitted = await submitChatGptJob(
      { kind: "image", version: protocolVersion, prompt: text, archive, follow, session, timeoutMs: budget },
      client,
    );
    if (background) return submittedOutcome("chatgpt", args, submitted);
    try {
      await waitForChatGptJob(submitted.id, {
        client,
        timeoutMs: budget + blockingWaitGraceMs,
      });
    } catch (error) {
      return waitTimedOut(context, error);
    }
    return writeImage(context, args, await readChatGptJob(submitted.id, { ...client, image: true }), {
      out,
      force,
    });
  },
};

/** Writes a finished image job's bytes to `out`, refusing to replace a file unless forced. */
async function writeImage(
  { writeLine }: ToolContext,
  args: ParsedArgs,
  read: JobReply,
  { out, force }: { out: string; force: boolean },
): Promise<CommandOutcome> {
  const reply = settledReply("chatgpt", read.job);
  if (reply.kind !== "image") throw new Error(`Job ${read.job.id} answered a prompt and has no image to write`);
  if (read.imageData === undefined) throw new Error(`The image of job ${read.job.id} is no longer stored`);
  const bytes = Buffer.from(read.imageData, "base64");
  try {
    await refuseExistingFile(out, force);
    await writeFile(out, bytes);
  } catch (error) {
    // The image exists, so sending its prompt again would generate a second one.
    throw new Error(
      `${error instanceof Error ? error.message : String(error)} The image was generated; ` +
        `write it with: mini-edith chatgpt job ${read.job.id} --out <file>`,
      { cause: error },
    );
  }
  if (bytes.length !== reply.bytes) {
    throw new Error(`${out} was written as ${bytes.length} bytes but ChatGPT reported ${reply.bytes}.`);
  }

  // The base64 payload appears in neither branch: the caller receives the file's location and what is
  // known about it, and the image itself only ever exists at `out`.
  if (args.output === "json") {
    return output({
      job: read.job.id,
      path: out,
      fileId: reply.fileId,
      fileName: reply.fileName,
      mimeType: reply.mimeType,
      bytes: reply.bytes,
      width: reply.width,
      height: reply.height,
      prompt: reply.prompt,
      conversationId: reply.conversationId,
      additional: reply.additional,
      archived: reply.archived,
      continued: reply.continued,
      elapsedMs: reply.elapsedMs,
    });
  }
  const size = reply.width && reply.height ? `, ${reply.width}x${reply.height}` : "";
  writeLine(`${out} (${reply.bytes} bytes, ${reply.mimeType}${size})`);
  if (reply.conversationId) writeLine(`Conversation: ${reply.conversationId}`);
  for (const extra of reply.additional) {
    // Named rather than written or discarded: one `--out` names one file, and an image this turn
    // produced that nothing mentioned would simply be lost.
    writeLine(`Also generated, not written: ${extra.fileName} (${extra.fileId}, ${extra.bytes} bytes)`);
  }
  return handled;
}

const job: CommandDefinition = {
  usage: "mini-edith chatgpt job <id> [--wait] [--timeout 300] [--out <file> | --images <dir>] [--force]",
  async execute(context, args) {
    validateOptions(args, ["wait", "timeout", "out", "images", "force", "json", "columns"]);
    const id = jobIdArgument(args, "ChatGPT job");
    const wait = booleanFlag(args, "wait", "ChatGPT job");
    const force = booleanFlag(args, "force", "ChatGPT job");
    const out = args.options.out === undefined ? undefined : requiredOption(args, "out");
    if (out !== undefined && args.options.images !== undefined) {
      throw new Error("--out writes an image job's file and --images a prompt job's images; pass one");
    }
    if (out !== undefined) await refuseExistingFile(out, force);
    // `--force` alone is accepted and ignored.
    const images = args.options.images === undefined ? undefined : await imagesOptions(context, args, "ChatGPT job");
    const seconds = waitSeconds(args);
    const client = { socketPath: context.config.chatgptSocket };
    let record: ChatGptJob;
    try {
      record = wait
        ? await waitForChatGptJob(id, {
            client,
            timeoutMs: seconds * 1_000,
          })
        : (await readChatGptJob(id, client)).job;
    } catch (error) {
      return waitTimedOut(context, error);
    }
    if (!isFinalJobState(record.state)) return pendingOutcome(args, record);
    const reply = settledReply("chatgpt", record);
    if (reply.kind === "prompt") return promptOutcome(context, args, record.id, reply, images);
    if (images !== undefined) throw new Error("This job generated an image; write it with: --out <file>");
    if (out === undefined) {
      if (args.output === "json") return output({ job: record.id, state: record.state, ...withoutPath(reply) });
      return output(`Job ${record.id} generated ${reply.fileName} (${reply.bytes} bytes). Write it with: --out <file>`);
    }
    return writeImage(context, args, await readChatGptJob(id, { ...client, image: true }), { out, force });
  },
};

/** The daemon's own artifact path stays inside the daemon; a caller learns where it wrote the image. */
function withoutPath(reply: StoredImageReply): Omit<StoredImageReply, "path" | "kind"> {
  const { path: _path, kind: _kind, ...rest } = reply;
  return rest;
}

const jobs: CommandDefinition = {
  usage: "mini-edith chatgpt jobs [--limit 20]",
  defaultColumns: jobListColumns,
  async execute({ config }, args) {
    validateOptions(args, ["limit", "json", "columns"]);
    if (args.positionals.length > 0) throw new Error("ChatGPT jobs accepts no arguments");
    const limit = integerOption(args, "limit", defaultJobListLimit, maxJobListLimit);
    const listed = await listChatGptJobs(limit, { socketPath: config.chatgptSocket });
    const now = Date.now();
    return output(listed.map((entry) => jobRow(entry, now)));
  },
};

const cancel: CommandDefinition = {
  usage: "mini-edith chatgpt cancel <id>",
  async execute({ config }, args) {
    validateOptions(args, ["json", "columns"]);
    const id = jobIdArgument(args, "ChatGPT cancel");
    const record = await cancelChatGptJob(id, { socketPath: config.chatgptSocket });
    if (args.output === "json") return output({ job: record.id, state: record.state });
    return output(`Job ${record.id} ${record.state}.`);
  },
};

const list: CommandDefinition = {
  usage: "mini-edith chatgpt list [--limit 20] [--offset 0]",
  defaultColumns: ["id", "title", "updated", "archived"],
  async execute({ config }, args) {
    validateOptions(args, ["limit", "offset", "json", "columns"]);
    if (args.positionals.length > 0) throw new Error("ChatGPT list accepts no arguments");
    const limit = integerOption(args, "limit", defaultListLimit, maxListLimit);
    // `integerOption` floors at 1, and an offset of 0 is the first page, so this is parsed separately.
    const offset = offsetOption(args);

    const reply = expect(
      await requestChatGpt(
        { kind: "list", version: protocolVersion, limit, offset },
        { socketPath: config.chatgptSocket },
      ),
      "list",
    );
    return output(reply.conversations.map((conversation) => ({ ...conversation })));
  },
};

const read: CommandDefinition = {
  usage:
    "mini-edith chatgpt read <conversation-id|url> [--images <dir> [--force]] | " +
    "mini-edith chatgpt read --session <name> [--images <dir> [--force]]",
  async execute(context, args) {
    const { config } = context;
    validateOptions(args, ["session", "images", "force", "json", "columns"]);
    const session = sessionOption(args);
    const imageOptions = await imagesOptions(context, args, "ChatGPT read");
    const [positional, ...extra] = args.positionals;
    if (extra.length > 0) throw new Error("ChatGPT read accepts one conversation id");
    // Exactly one of the two, so a caller who bound a name never retypes a UUID and a caller who gave
    // both is told which one mini-edith would have ignored rather than finding out from the transcript.
    if (positional !== undefined && session !== undefined) {
      throw new Error("ChatGPT read takes either a conversation id or --session <name>, not both");
    }
    const conversation =
      positional === undefined
        ? await resolveSessionConversation(config.chatgptSocket, session)
        : conversationIdOf(positional);

    const reply = expect(
      await requestChatGpt(
        { kind: "read", version: protocolVersion, conversation },
        { socketPath: config.chatgptSocket },
      ),
      "read",
    );
    const turns = [];
    for (const [index, turn] of reply.turns.entries()) {
      const images = await savedImages(context, turn.images ?? [], imageOptions, `turn-${index + 1}-image-`);
      turns.push({ ...turn, images });
    }
    if (args.output === "json") {
      return output({ conversation: reply.conversation, title: reply.title, turns });
    }
    return output(formatTranscript({ conversation: reply.conversation, title: reply.title, turns }));
  },
};

const sessions: CommandDefinition = {
  usage: "mini-edith chatgpt sessions",
  defaultColumns: ["session", "conversation", "title"],
  async execute({ config }, args) {
    validateOptions(args, ["json", "columns"]);
    if (args.positionals.length > 0) throw new Error("ChatGPT sessions accepts no arguments");
    const reply = expect(
      await requestChatGpt({ kind: "sessions", version: protocolVersion }, { socketPath: config.chatgptSocket }),
      "sessions",
    );
    // `title` is filled with the empty string rather than omitted, so a table with one untitled binding
    // still renders the column instead of failing on a name no row carries.
    return output(reply.sessions.map((binding) => ({ ...binding, title: binding.title ?? "" })));
  },
};

/** The first page is offset 0, which `integerOption`'s floor of 1 cannot express. */
function offsetOption(args: ParsedArgs): number {
  const value = args.options.offset;
  if (value === undefined) return 0;
  const parsed = typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error("--offset must be an integer of 0 or more");
  return parsed;
}

/** Turns `read --session <name>` into the id that session is bound to, naming the fix when it is not. */
async function resolveSessionConversation(socketPath: string, session: string | undefined): Promise<string> {
  if (session === undefined) {
    throw new Error("ChatGPT read requires a conversation id or --session <name>");
  }
  const reply = expect(
    await requestChatGpt({ kind: "sessions", version: protocolVersion }, { socketPath }),
    "sessions",
  );
  const binding = reply.sessions.find((candidate) => candidate.session === session);
  if (!binding) {
    throw new Error(`No ChatGPT session named "${session}". List them with: mini-edith chatgpt sessions`);
  }
  return binding.conversation;
}

/** How long the import waits for a stopped daemon to let go of the profile before giving up. */
const releaseTimeoutMs = 30_000;
const releasePollMs = 200;

const profiles: CommandDefinition = {
  usage: `mini-edith chatgpt profiles [--from <${chromiumBrowserNames.join("|")}>] [--dir <user-data-dir>]`,
  defaultColumns: ["browser", "profile", "directory", "session"],
  async execute(_context, args) {
    validateOptions(args, ["from", "dir", "json", "columns"]);
    if (args.positionals.length > 0) throw new Error("ChatGPT profiles accepts no arguments");
    // Unconfirmed on purpose, and the reason is in the listing itself: it reads cookie names and hosts,
    // never a value, so it opens no Keychain item and decrypts nothing. Making the user authorise a
    // decryption just to learn which profile to name would be the wrong way round.
    if (!chromiumImportSupported()) throw new Error(unsupportedPlatformMessage(chatgptImportTarget));

    const listings = await listChromiumProfiles(
      {
        browser: strictStringOption(args, "from", "") || undefined,
        directory: strictStringOption(args, "dir", "") || undefined,
      },
      chatgptImportTarget,
    );
    return output(
      listings.map((listing) => ({
        browser: listing.browser,
        profile: listing.profile,
        directory: listing.directory,
        session: listing.session,
      })),
    );
  },
};

const importSession: CommandDefinition = {
  usage: [
    `mini-edith chatgpt import-session --from <${chromiumBrowserNames.join("|")}> [--profile <name>]`,
    "        [--dir <user-data-dir>] [--restart] --confirm",
  ],
  async execute({ config, writeLine, logger }, args) {
    validateOptions(args, ["from", "profile", "dir", "restart", "confirm", "json", "columns"]);
    if (args.positionals.length > 0) throw new Error("ChatGPT import-session accepts no arguments");
    const from = requiredOption(args, "from");
    const profileName = strictStringOption(args, "profile", "") || undefined;
    const directory = strictStringOption(args, "dir", "") || undefined;
    const restart = booleanFlag(args, "restart", "ChatGPT import-session");

    // Before the confirmation, because on an unsupported platform no flag makes this work and the
    // machine is the reason; being told to add --confirm first would be two round trips to one wall.
    if (!chromiumImportSupported()) throw new Error(unsupportedPlatformMessage(chatgptImportTarget));
    // Before the profile is read, because reading it asks macOS to unlock another browser's Keychain
    // item. That prompt is the side effect worth confirming; the local cookie write is recoverable.
    requireConfirmation(
      args.options.confirm,
      "ChatGPT import-session reads the source browser's Keychain item and requires explicit --confirm",
      "chatgpt",
    );

    const source = await resolveChromiumProfile({ browser: from, profileName, directory });
    const cookies = await readImportableCookies(source, chatgptImportTarget);
    // Refused before anything is stopped or written. A source profile that is merely signed out is the
    // likeliest mistake here, and acting on it would replace a working session with an anonymous one.
    if (sessionCookieNames(chatgptImportTarget, cookies).length === 0) {
      throw new Error(
        `${source.label} profile "${source.profileName}" carries no ChatGPT session. ` +
          `Sign in to ChatGPT in ${source.label} first, then rerun this command.`,
      );
    }

    if (restart) await stopForImport(config, writeLine, args.output === "json");
    if (args.output !== "json") writeLine(clearanceNotice);
    const { sessionCookies: landed, clearance } = await new ChatGptBrowser(config, logger).importSession(cookies);
    const restarted = restart ? await restartDaemon(config) : undefined;
    const signedIn = restarted?.signedIn;

    const result = {
      browser: source.label,
      profile: source.profileName,
      directory: source.profileDirectory,
      imported: cookies.length,
      sessionCookies: landed,
      clearance,
      restarted: restart,
      signedIn: signedIn ?? "",
      challenged: restarted ? restarted.challenged === true : "",
    };
    if (args.output === "json") return output(result);

    writeLine(`Imported ${cookies.length} cookies from ${source.label} profile "${source.profileName}".`);
    writeLine(`Session cookies now in the ChatGPT profile: ${landed.join(", ")}`);
    // Said once, on the one surface that knows it happened. The imported session is the same session,
    // not a copy of it: signing out in the source browser ends this one too.
    writeLine(`This shares ${source.label}'s session rather than copying it; signing out there ends it here.`);
    // Not fatal: the session landed, and the held window repeats this on its first blocked page load.
    if (clearance !== "cleared") writeLine(clearanceMissedNotice[clearance]);
    if (!restart) {
      writeLine("Start the session with: mini-edith chatgpt serve");
    } else if (signedIn) {
      writeLine("ChatGPT is signed in and ready.");
    } else if (restarted?.challenged) {
      writeLine(clearingNotice);
    } else {
      writeLine("ChatGPT restarted but does not report a signed-in session. Check: mini-edith chatgpt status");
    }
    return handled;
  },
};

/** Asks a running daemon to stop and waits for it to drop the profile lock the import needs. */
async function stopForImport(config: Config, writeLine: (message: string) => void, quiet: boolean): Promise<void> {
  try {
    await requestChatGpt({ kind: "stop", version: protocolVersion }, { socketPath: config.chatgptSocket });
  } catch {
    // No reachable daemon is the ordinary case for --restart on a stopped session, not a failure.
    return;
  }
  if (!quiet) writeLine("Stopping the running ChatGPT session.");
  const lock = profileLockDirectory(config.chatgptProfile);
  const deadline = Date.now() + releaseTimeoutMs;
  while (Date.now() < deadline) {
    if (!(await pathExists(lock))) return;
    await new Promise((settle) => setTimeout(settle, releasePollMs));
  }
  // Not fatal here: the import's own lock acquisition refuses next, and its message already names the
  // holder and the remedy. Throwing a second, vaguer version of that would only hide it.
}

/** Restarts the daemon after an import and reports whether the imported session actually signed in. */
async function restartDaemon(config: Config): Promise<DaemonState> {
  await mkdir(config.dataRoot, { recursive: true, mode: dataDirectoryMode });
  const started = await startBackgroundDaemon({
    launcherPath: resolve(process.argv[1] ?? ""),
    logPath: join(config.dataRoot, daemonLogName),
    probe: async () => {
      try {
        const reply = await requestChatGpt(
          { kind: "status", version: protocolVersion },
          { socketPath: config.chatgptSocket },
        );
        return daemonState(reply);
      } catch {
        return undefined;
      }
    },
  });
  return started;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

const status: CommandDefinition = {
  usage: "mini-edith chatgpt status",
  defaultColumns: ["running", "browserOpen", "signedIn", "challenged", "busy", "queued", "job", "pid", "uptimeSeconds"],
  async execute({ config }, args) {
    validateOptions(args, ["json", "columns"]);
    if (args.positionals.length > 0) throw new Error("ChatGPT status accepts no arguments");
    let reply: ChatGptReply;
    try {
      reply = await requestChatGpt({ kind: "status", version: protocolVersion }, { socketPath: config.chatgptSocket });
    } catch {
      // A missing daemon is the ordinary answer to "is it running", not a failure to report.
      return output({
        running: false,
        browserOpen: false,
        signedIn: false,
        challenged: false,
        busy: false,
        queued: 0,
        job: "",
        pid: "",
        uptimeSeconds: "",
      });
    }
    const value = expect(reply, "status");
    return output({
      running: true,
      browserOpen: value.browserOpen,
      signedIn: value.signedIn,
      challenged: value.challenged === true,
      busy: value.busy,
      queued: value.queued ?? 0,
      job: value.job ?? "",
      pid: value.pid,
      uptimeSeconds: Math.round(value.uptimeMs / 1_000),
    });
  },
};

const stop: CommandDefinition = {
  usage: "mini-edith chatgpt stop [--force]",
  output: false,
  async execute(context, args) {
    const { config, writeLine } = context;
    validateOptions(args, ["force"]);
    if (args.positionals.length > 0) throw new Error("ChatGPT stop accepts no arguments");
    const force = booleanFlag(args, "force", "ChatGPT stop");
    let reply: ChatGptReply;
    try {
      reply = await requestChatGpt(
        force ? { kind: "stop", version: protocolVersion, force: true } : { kind: "stop", version: protocolVersion },
        { socketPath: config.chatgptSocket },
      );
    } catch (error) {
      // Unreachable rather than refusing: there is no session to signal, so the client's own
      // instruction — which already says how to start one — is the whole answer.
      writeLine(error instanceof Error ? error.message : String(error));
      return handled;
    }
    if (reply.kind === "stop") {
      writeLine("ChatGPT session stopping.");
      return handled;
    }
    if (reply.kind === "error" && reply.code === "BUSY") {
      // A refusal to drop a running turn, not a broken daemon: signalling it would do what --force asks.
      writeLine(reply.message);
      context.setExitCode(1);
      return handled;
    }
    // Answered, but refused the frame. `stop` is the one command that must not leave a running daemon
    // behind when it is told no, because every instruction mini-edith prints for a broken session ends here.
    writeLine(reply.kind === "error" ? reply.message : `ChatGPT daemon replied with ${reply.kind}, expected stop.`);
    const stopped = await stopHeldDaemon({ lockDirectory: profileLockDirectory(config.chatgptProfile) });
    if (stopped.outcome === "unknown") {
      writeLine('Its process could not be identified. Find it with: ps ax | grep "mini-edith.* chatgpt serve"');
    } else if (stopped.outcome === "gone") {
      writeLine(`Its process (pid ${stopped.pid}) is already gone.`);
    } else {
      writeLine(`Stopped it by signalling pid ${stopped.pid} instead.`);
    }
    return handled;
  },
};

/** Turns the daemon's error reply into a thrown error, so a caller never reads a failure as a result. */
function expect<K extends ChatGptReply["kind"]>(reply: ChatGptReply, kind: K): Extract<ChatGptReply, { kind: K }> {
  if (reply.kind === "error") throw new Error(reply.message);
  if (reply.kind !== kind) throw new Error(`ChatGPT daemon replied with ${reply.kind}, expected ${kind}`);
  return reply as Extract<ChatGptReply, { kind: K }>;
}

export const chatgptTool: ToolDefinition = {
  area: "chatgpt",
  aliases: ["gpt"],
  title: "ChatGPT",
  summary: "Prompt ChatGPT with web search, collect its citations, and generate images",
  commands: {
    serve,
    prompt,
    image,
    job,
    jobs,
    cancel,
    list,
    read,
    sessions,
    status,
    stop,
    profiles,
    "import-session": importSession,
  },
  unknownCommand: {
    usage: [],
    async execute(_context, args) {
      throw new Error(`Unknown ChatGPT command: ${args.command || "(missing)"}`);
    },
  },
};
