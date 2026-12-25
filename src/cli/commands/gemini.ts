import { mkdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { GeminiBrowser, unusualTrafficMessage } from "@/browser/gemini.ts";
import type { Config } from "@/core/config.ts";
import { dataDirectoryMode } from "@/core/data-root.ts";
import { requireConfirmation } from "@/core/errors.ts";
import {
  chromiumBrowserNames,
  chromiumImportSupported,
  geminiImportTarget,
  listChromiumProfiles,
  readImportableCookies,
  resolveChromiumProfile,
  sessionCookieNames,
  unsupportedPlatformMessage,
} from "@/core/session/chromium-profile.ts";
import { profileLockDirectory } from "@/core/session/lock.ts";
import { startBackgroundDaemon, stopHeldDaemon, type DaemonState } from "@/services/chatgpt/launcher.ts";
import { formatSources } from "@/services/gemini/citations.ts";
import { isFinalJobState, JobStore, maxJobListLimit } from "@/services/assistant/jobs.ts";
import { settledReply } from "@/services/assistant/wait.ts";
import {
  callGemini,
  cancelGeminiJob,
  geminiLogName,
  listGeminiJobs,
  readGeminiJob,
  requestGemini,
  submitGeminiJob,
  waitForGeminiJob,
} from "@/services/gemini/client.ts";
import { GeminiDaemon } from "@/services/gemini/daemon.ts";
import {
  geminiProtocolVersion,
  maxFileBytes,
  maxFiles,
  parseConversationId,
  parseGeminiModel,
  parseSessionName,
  type GeminiFilePayload,
  type GeminiJob,
  type GeminiReply,
  type PromptReply,
} from "@/services/gemini/protocol.ts";
import { GeminiSessionStore } from "@/services/gemini/sessions.ts";
import { formatGeminiTranscript } from "@/services/gemini/transcript.ts";
import {
  integerOption,
  repeatedOption,
  requiredOption,
  strictStringOption,
  validateOptions,
  type ParsedArgs,
} from "@/cli/args.ts";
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
import { handled, output, type CommandDefinition, type CommandOutcome, type ToolDefinition } from "@/cli/types.ts";

/**
 * Gemini is reached by driving its web app in a held, headed browser, like ChatGPT: a daemon owns the
 * session and the other commands are thin clients of its socket. See docs/decisions/019_gemini_prompting.md.
 */

const maxTimeoutSeconds = 3_600;
const defaultTimeoutSeconds = 300;
const maxListLimit = 100;
const defaultListLimit = 20;

const version = geminiProtocolVersion;

function booleanFlag(args: ParsedArgs, name: string, label: string): boolean {
  const value = args.options[name];
  if (value !== undefined && value !== true) throw new Error(`${label} --${name} accepts no value`);
  return value === true;
}

function followOption(args: ParsedArgs): true | string | undefined {
  const value = args.options.continue;
  if (value === undefined) return undefined;
  if (value === true) return true;
  if (typeof value !== "string" || value.length === 0) throw new Error("--continue requires a value");
  return parseConversationId(value);
}

function sessionOption(args: ParsedArgs): string | undefined {
  const value = args.options.session;
  if (value === undefined) return undefined;
  if (value === true) throw new Error("--session requires a name");
  return parseSessionName(value);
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
  ".heic": "image/heic",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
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

/** The MIME type mini-edith declares for a file, by extension; source files go as plain text. */
export function mimeTypeFor(name: string): string {
  return mimeTypes[extname(name).toLowerCase()] ?? "application/octet-stream";
}

/**
 * Reads every `--file` against the caller's directory, refusing before anything is sent.
 *
 * Relative to `cwd` rather than the process, so a test can name the directory.
 */
export async function readAttachments(cwd: string, paths: readonly string[]): Promise<GeminiFilePayload[]> {
  if (paths.length > maxFiles) throw new Error(`At most ${maxFiles} files can be attached to one prompt`);
  const names = new Set<string>();
  const files: GeminiFilePayload[] = [];
  for (const path of paths) {
    const absolute = resolve(cwd, path);
    const info = await stat(absolute).catch(() => undefined);
    if (!info?.isFile()) throw new Error(`--file ${path} is not a readable file`);
    if (info.size === 0) throw new Error(`--file ${path} is empty`);
    if (info.size > maxFileBytes) throw new Error(`--file ${path} is larger than ${maxFileBytes / 1024 / 1024} MB`);
    const name = basename(absolute);
    // The read-back matches attachments by name, so two files sharing one could not be told apart.
    if (names.has(name)) throw new Error(`Two attached files are named ${name}; rename one`);
    names.add(name);
    files.push({ name, mimeType: mimeTypeFor(name), data: (await readFile(absolute)).toString("base64") });
  }
  return files;
}

async function probe(config: Config): Promise<DaemonState | undefined> {
  try {
    const reply = await requestGemini({ kind: "status", version }, { socketPath: config.geminiSocket });
    return reply.kind === "status"
      ? { browserOpen: reply.browserOpen, signedIn: reply.signedIn, challenged: reply.challenged }
      : undefined;
  } catch {
    return undefined;
  }
}

const auth: CommandDefinition = {
  usage: "mini-edith gemini auth [--refresh]",
  authentication: true,
  output: false,
  async execute({ config, writeLine, logger }, args) {
    validateOptions(args, ["refresh"]);
    if (args.positionals.length > 0) throw new Error("Gemini auth accepts no arguments");
    const refresh = booleanFlag(args, "refresh", "Gemini auth");
    if (await probe(config)) {
      throw new Error(
        "mini-edith gemini serve is running and holds the profile. Stop it first: mini-edith gemini stop",
      );
    }
    const outcome = await new GeminiBrowser(config, logger).authenticate({
      refresh,
      onWindow: () =>
        writeLine("Sign in to Google in the window that opens; it closes by itself once you are signed in."),
    });
    writeLine(outcome === "already-signed-in" ? "Gemini is already signed in." : "Gemini is signed in.");
    writeLine("Start the session with: mini-edith gemini serve");
    return handled;
  },
};

const serve: CommandDefinition = {
  usage: "mini-edith gemini serve [--foreground]",
  output: false,
  async execute({ config, writeLine, logger }, args) {
    validateOptions(args, ["foreground"]);
    if (args.positionals.length > 0) throw new Error("Gemini serve accepts no arguments");
    if (!booleanFlag(args, "foreground", "Gemini serve")) return startInBackground(config, writeLine);

    const browser = new GeminiBrowser(config, logger);
    await browser.start();
    const daemon = new GeminiDaemon({
      socketPath: config.geminiSocket,
      session: browser,
      sessions: new GeminiSessionStore({ path: config.geminiSessions, logger }),
      jobs: new JobStore({ directory: config.geminiJobs, area: "gemini", logger }),
      logger,
    });
    browser.onWindowLost(() => {
      writeLine("The Gemini browser window was closed. Stopping the session.");
      daemon.stop();
    });
    if (!(await browser.started())) daemon.stop();
    await daemon.listen();
    writeLine(`Gemini is listening on ${config.geminiSocket}`);
    writeLine(
      (await browser.signedIn())
        ? "Gemini is signed in and ready."
        : "Gemini is not signed in; prompts will fail. Stop it and run: mini-edith gemini auth",
    );
    writeLine('Prompt from another terminal: mini-edith gemini prompt "<text>"');
    writeLine("Stop with Ctrl-C, or: mini-edith gemini stop");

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
    writeLine("Gemini session closed.");
    return handled;
  },
};

async function startInBackground(config: Config, writeLine: (message: string) => void): Promise<CommandOutcome> {
  await mkdir(config.dataRoot, { recursive: true, mode: dataDirectoryMode });
  const logPath = join(config.dataRoot, geminiLogName);
  const started = await startBackgroundDaemon({
    launcherPath: resolve(process.argv[1] ?? ""),
    logPath,
    area: "gemini",
    probe: () => probe(config),
  });
  writeLine(started.spawned ? `Gemini is running in the background. Log: ${logPath}` : "Gemini is already running.");
  if (!started.browserOpen) {
    writeLine(
      "The running Gemini session has lost its browser window and cannot answer a prompt. " +
        "Restart it: mini-edith gemini stop && mini-edith gemini serve",
    );
  } else if (started.challenged) {
    writeLine(unusualTrafficMessage);
  } else if (!started.signedIn) {
    writeLine("Gemini is not signed in. Stop it and sign in: mini-edith gemini stop && mini-edith gemini auth");
  }
  writeLine('Prompt with: mini-edith gemini prompt "<text>"');
  writeLine("Stop with: mini-edith gemini stop");
  return handled;
}

const prompt: CommandDefinition = {
  usage: [
    'mini-edith gemini prompt "<text>" [--model <name>] [--file <path>]... [--search]',
    "        [--continue[=<id>]] [--session <name>] [--new] [--timeout 300] [--async]",
  ],
  async execute(context, args) {
    const { config, cwd } = context;
    validateOptions(args, [
      "model",
      "file",
      "search",
      "continue",
      "session",
      "new",
      "timeout",
      "async",
      "json",
      "columns",
    ]);
    const background = asyncFlag(args, "Gemini prompt");
    const session = sessionOption(args);
    const text = args.positionals.join(" ").trim();
    if (!text) throw new Error("Gemini prompt requires the prompt text");
    const modelValue = args.options.model;
    if (modelValue === true) throw new Error("--model requires a value");
    const model = parseGeminiModel(modelValue);
    const search = booleanFlag(args, "search", "Gemini prompt");
    const follow = followOption(args);
    const fresh = booleanFlag(args, "new", "Gemini prompt");
    if (fresh && follow !== undefined) throw new Error("--new and --continue cannot be combined");
    const timeoutMs = integerOption(args, "timeout", defaultTimeoutSeconds, maxTimeoutSeconds) * 1_000;
    const files = await readAttachments(cwd, repeatedOption(args, "file"));

    const client = { socketPath: config.geminiSocket };
    const submitted = await submitGeminiJob(
      {
        kind: "prompt",
        version,
        prompt: text,
        ...(model === undefined ? {} : { model }),
        files,
        search,
        ...(follow === undefined ? {} : { follow }),
        ...(session === undefined ? {} : { session }),
        ...(fresh ? { fresh: true as const } : {}),
        timeoutMs,
      },
      client,
    );
    if (background) return submittedOutcome("gemini", args, submitted);
    try {
      const job = await waitForGeminiJob(submitted.id, {
        client,
        timeoutMs: timeoutMs + blockingWaitGraceMs,
      });
      return promptOutcome(args, job.id, settledReply("gemini", job));
    } catch (error) {
      return waitTimedOut(context, error);
    }
  },
};

function promptOutcome(args: ParsedArgs, job: string, answer: PromptReply): CommandOutcome {
  if (args.output === "json") {
    return output({
      job,
      prompt: answer.prompt,
      response: answer.answer,
      sources: answer.sources,
      model: answer.model,
      label: answer.label ?? "",
      modelName: answer.modelName ?? "",
      conversation: answer.conversation,
      continued: answer.continued,
      session: answer.session,
      files: answer.files,
      elapsedMs: answer.elapsedMs,
    });
  }
  const sources = formatSources(answer.sources);
  return output(sources ? `${answer.answer}\n\n${sources}` : answer.answer);
}

const job: CommandDefinition = {
  usage: "mini-edith gemini job <id> [--wait] [--timeout 300]",
  async execute(context, args) {
    validateOptions(args, ["wait", "timeout", "json", "columns"]);
    const id = jobIdArgument(args, "Gemini job");
    const wait = booleanFlag(args, "wait", "Gemini job");
    const seconds = waitSeconds(args);
    const client = { socketPath: context.config.geminiSocket };
    let record: GeminiJob;
    try {
      record = wait
        ? await waitForGeminiJob(id, {
            client,
            timeoutMs: seconds * 1_000,
          })
        : await readGeminiJob(id, client);
    } catch (error) {
      return waitTimedOut(context, error);
    }
    if (!isFinalJobState(record.state)) return pendingOutcome(args, record);
    return promptOutcome(args, record.id, settledReply("gemini", record));
  },
};

const jobs: CommandDefinition = {
  usage: "mini-edith gemini jobs [--limit 20]",
  defaultColumns: jobListColumns,
  async execute({ config }, args) {
    validateOptions(args, ["limit", "json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Gemini jobs accepts no arguments");
    const limit = integerOption(args, "limit", defaultJobListLimit, maxJobListLimit);
    const listed = await listGeminiJobs(limit, { socketPath: config.geminiSocket });
    const now = Date.now();
    return output(listed.map((entry) => jobRow(entry, now)));
  },
};

const cancel: CommandDefinition = {
  usage: "mini-edith gemini cancel <id>",
  async execute({ config }, args) {
    validateOptions(args, ["json", "columns"]);
    const id = jobIdArgument(args, "Gemini cancel");
    const record = await cancelGeminiJob(id, { socketPath: config.geminiSocket });
    if (args.output === "json") return output({ job: record.id, state: record.state });
    return output(`Job ${record.id} ${record.state}.`);
  },
};

const models: CommandDefinition = {
  usage: "mini-edith gemini models",
  defaultColumns: ["model", "label", "available", "selected"],
  async execute({ config }, args) {
    validateOptions(args, ["json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Gemini models accepts no arguments");
    const reply = await callGemini({ kind: "models", version }, "models", { socketPath: config.geminiSocket });
    return output(reply.models.map((entry) => ({ ...entry })));
  },
};

const list: CommandDefinition = {
  usage: "mini-edith gemini list [--limit 20]",
  defaultColumns: ["id", "title", "updated"],
  async execute({ config }, args) {
    validateOptions(args, ["limit", "json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Gemini list accepts no arguments");
    const limit = integerOption(args, "limit", defaultListLimit, maxListLimit);
    const reply = await callGemini({ kind: "list", version, limit }, "list", { socketPath: config.geminiSocket });
    return output(
      reply.conversations.map((conversation) => ({ ...conversation, updated: conversation.updated ?? "" })),
    );
  },
};

const read: CommandDefinition = {
  usage: "mini-edith gemini read <conversation-id> | mini-edith gemini read --session <name>",
  async execute({ config }, args) {
    validateOptions(args, ["session", "json", "columns"]);
    const session = sessionOption(args);
    const [positional, ...extra] = args.positionals;
    if (extra.length > 0) throw new Error("Gemini read accepts one conversation id");
    if (positional !== undefined && session !== undefined) {
      throw new Error("Gemini read takes either a conversation id or --session <name>, not both");
    }
    const conversation =
      positional !== undefined
        ? parseConversationId(positional)
        : await resolveSessionConversation(config.geminiSocket, session);
    const reply = await callGemini({ kind: "read", version, conversation }, "read", {
      socketPath: config.geminiSocket,
    });
    if (args.output === "json") {
      return output({ conversation: reply.conversation, title: reply.title ?? "", turns: reply.turns });
    }
    return output(formatGeminiTranscript(reply));
  },
};

async function resolveSessionConversation(socketPath: string, session: string | undefined): Promise<string> {
  if (session === undefined) throw new Error("Gemini read requires a conversation id or --session <name>");
  const reply = await callGemini({ kind: "sessions", version }, "sessions", { socketPath });
  const binding = reply.sessions.find((candidate) => candidate.session === session);
  if (!binding) throw new Error(`No Gemini session named "${session}". List them with: mini-edith gemini sessions`);
  return binding.conversation;
}

const sessions: CommandDefinition = {
  usage: "mini-edith gemini sessions",
  defaultColumns: ["session", "conversation", "title"],
  async execute({ config }, args) {
    validateOptions(args, ["json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Gemini sessions accepts no arguments");
    const reply = await callGemini({ kind: "sessions", version }, "sessions", { socketPath: config.geminiSocket });
    return output(reply.sessions.map((binding) => ({ ...binding, title: binding.title ?? "" })));
  },
};

const status: CommandDefinition = {
  usage: "mini-edith gemini status",
  defaultColumns: ["running", "browserOpen", "signedIn", "challenged", "busy", "queued", "job", "pid", "uptimeSeconds"],
  async execute({ config }, args) {
    validateOptions(args, ["json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Gemini status accepts no arguments");
    let reply: GeminiReply;
    try {
      reply = await requestGemini({ kind: "status", version }, { socketPath: config.geminiSocket });
    } catch {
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
    if (reply.kind !== "status") throw new Error(reply.kind === "error" ? reply.message : `Unexpected ${reply.kind}`);
    return output({
      running: true,
      browserOpen: reply.browserOpen,
      signedIn: reply.signedIn,
      challenged: reply.challenged,
      busy: reply.busy,
      queued: reply.queued ?? 0,
      job: reply.job ?? "",
      pid: reply.pid,
      uptimeSeconds: Math.round(reply.uptimeMs / 1_000),
    });
  },
};

const stop: CommandDefinition = {
  usage: "mini-edith gemini stop [--force]",
  output: false,
  async execute(context, args) {
    const { config, writeLine } = context;
    validateOptions(args, ["force"]);
    if (args.positionals.length > 0) throw new Error("Gemini stop accepts no arguments");
    const force = booleanFlag(args, "force", "Gemini stop");
    let reply: GeminiReply;
    try {
      reply = await requestGemini(force ? { kind: "stop", version, force: true } : { kind: "stop", version }, {
        socketPath: config.geminiSocket,
      });
    } catch (error) {
      writeLine(error instanceof Error ? error.message : String(error));
      return handled;
    }
    if (reply.kind === "stop") {
      writeLine("Gemini session stopping.");
      return handled;
    }
    if (reply.kind === "error" && reply.code === "BUSY") {
      // A refusal to drop a running turn, not a daemon that cannot be reached: signalling it would do what --force asks.
      writeLine(reply.message);
      context.setExitCode(1);
      return handled;
    }
    writeLine(reply.kind === "error" ? reply.message : `Gemini daemon replied with ${reply.kind}, expected stop.`);
    const stopped = await stopHeldDaemon({ lockDirectory: profileLockDirectory(config.geminiProfile) });
    if (stopped.outcome === "unknown") {
      writeLine('Its process could not be identified. Find it with: ps ax | grep "mini-edith.* gemini serve"');
    } else if (stopped.outcome === "gone") {
      writeLine(`Its process (pid ${stopped.pid}) is already gone.`);
    } else {
      writeLine(`Stopped it by signalling pid ${stopped.pid} instead.`);
    }
    return handled;
  },
};

const profiles: CommandDefinition = {
  usage: `mini-edith gemini profiles [--from <${chromiumBrowserNames.join("|")}>] [--dir <user-data-dir>]`,
  defaultColumns: ["browser", "profile", "directory", "session"],
  async execute(_context, args) {
    validateOptions(args, ["from", "dir", "json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Gemini profiles accepts no arguments");
    if (!chromiumImportSupported()) throw new Error(unsupportedPlatformMessage(geminiImportTarget));
    const listings = await listChromiumProfiles(
      {
        browser: strictStringOption(args, "from", "") || undefined,
        directory: strictStringOption(args, "dir", "") || undefined,
      },
      geminiImportTarget,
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
    `mini-edith gemini import-session --from <${chromiumBrowserNames.join("|")}> [--profile <name>]`,
    "        [--dir <user-data-dir>] --confirm",
  ],
  async execute({ config, writeLine, logger }, args) {
    validateOptions(args, ["from", "profile", "dir", "confirm", "json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Gemini import-session accepts no arguments");
    const from = requiredOption(args, "from");
    const profileName = strictStringOption(args, "profile", "") || undefined;
    const directory = strictStringOption(args, "dir", "") || undefined;
    if (!chromiumImportSupported()) throw new Error(unsupportedPlatformMessage(geminiImportTarget));
    requireConfirmation(
      args.options.confirm,
      "Gemini import-session reads the source browser's Keychain item and copies its whole Google account session; " +
        "it requires explicit --confirm",
      "gemini",
    );
    if (await probe(config)) {
      throw new Error(
        "mini-edith gemini serve is running and holds the profile. Stop it first: mini-edith gemini stop",
      );
    }
    const source = await resolveChromiumProfile({ browser: from, profileName, directory });
    const cookies = await readImportableCookies(source, geminiImportTarget);
    if (sessionCookieNames(geminiImportTarget, cookies).length === 0) {
      throw new Error(
        `${source.label} profile "${source.profileName}" carries no Google session. ` +
          `Sign in to Google in ${source.label} first, then rerun this command.`,
      );
    }
    const { sessionCookies } = await new GeminiBrowser(config, logger).importSession(cookies);
    const result = {
      browser: source.label,
      profile: source.profileName,
      directory: source.profileDirectory,
      imported: cookies.length,
      sessionCookies,
    };
    if (args.output === "json") return output(result);
    writeLine(`Imported ${cookies.length} cookies from ${source.label} profile "${source.profileName}".`);
    writeLine(`Session cookies now in the Gemini profile: ${sessionCookies.join(", ")}`);
    writeLine(
      `Google revokes a session that two browsers keep using: do not use Google in that ${source.label} profile ` +
        "again, or both copies are signed out (signing out there ends it here too). " +
        "mini-edith gemini auth signs the Gemini profile in on its own instead.",
    );
    writeLine("Start the session with: mini-edith gemini serve");
    return handled;
  },
};

export const geminiTool: ToolDefinition = {
  area: "gemini",
  title: "Gemini",
  summary: "Prompt Gemini with files and model choice, require Search grounding, and continue conversations",
  commands: {
    auth,
    serve,
    prompt,
    job,
    jobs,
    cancel,
    models,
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
      throw new Error(`Unknown Gemini command: ${args.command || "(missing)"}`);
    },
  },
};
