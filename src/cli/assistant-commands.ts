import { mkdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import type { Config } from "@/core/config.ts";
import { dataDirectoryMode } from "@/core/data-root.ts";
import type { Logger } from "@/core/debug.ts";
import { profileLockDirectory } from "@/core/session/lock.ts";
import { requestAssistant, type assistantJobCalls, type ServedArea } from "@/services/assistant/client.ts";
import { maxFileBytes, maxFiles, type ErrorReply, type FilePayload } from "@/services/assistant/frames.ts";
import { areaTitles, isFinalJobState, maxJobListLimit, type JobRecord } from "@/services/assistant/jobs.ts";
import type { StatusReply } from "@/services/assistant/server.ts";
import { settledReply } from "@/services/assistant/wait.ts";
import { startBackgroundDaemon, stopHeldDaemon, type DaemonState } from "@/services/chatgpt/launcher.ts";
import { integerOption, validateOptions, type ParsedArgs } from "./args.ts";
import {
  defaultJobListLimit,
  jobIdArgument,
  jobListColumns,
  jobRow,
  pendingOutcome,
  waitSeconds,
  waitTimedOut,
} from "./jobs.ts";
import { handled, output, type CommandDefinition, type CommandOutcome } from "./types.ts";

/** What the Gemini and Perplexity adapters share: prompt options, attached files, and the daemon's commands. */

export function booleanFlag(args: ParsedArgs, name: string, label: string): boolean {
  const value = args.options[name];
  if (value !== undefined && value !== true) throw new Error(`${label} --${name} accepts no value`);
  return value === true;
}

export function followOption(args: ParsedArgs, parse: (value: unknown) => string): true | string | undefined {
  const value = args.options.continue;
  if (value === undefined) return undefined;
  if (value === true) return true;
  if (typeof value !== "string" || value.length === 0) throw new Error("--continue requires a value");
  return parse(value);
}

export function sessionOption(args: ParsedArgs, parse: (value: unknown) => string): string | undefined {
  const value = args.options.session;
  if (value === undefined) return undefined;
  if (value === true) throw new Error("--session requires a name");
  return parse(value);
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
export async function readAttachments(cwd: string, paths: readonly string[]): Promise<FilePayload[]> {
  if (paths.length > maxFiles) throw new Error(`At most ${maxFiles} files can be attached to one prompt`);
  const names = new Set<string>();
  const files: FilePayload[] = [];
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

/** What one assistant's daemon commands need to know of it. */
export interface HeldAssistant<Prompt, Stored, Reply> {
  area: ServedArea;
  version: number;
  socket: (config: Config) => string;
  profile: (config: Config) => string;
  logName: string;
  /** What to print when a bot check, not a missing session, holds the window. */
  challenged: string;
  /** Whether `status` says if the browser is headless, for an area whose browser can be either. */
  reportsHeadless?: boolean;
  jobs: ReturnType<typeof assistantJobCalls<Prompt, Stored, Reply>>;
  outcome: (args: ParsedArgs, job: string, reply: Reply) => CommandOutcome;
  /** The window and the daemon a foreground serve runs. */
  open: (config: Config, logger: Logger | undefined) => { browser: HeldBrowser; daemon: HeldDaemon };
}

export interface HeldBrowser {
  start(): Promise<void>;
  started(): Promise<boolean>;
  signedIn(): Promise<boolean>;
  onWindowLost(listener: () => void): void;
  close(): Promise<void>;
}

export interface HeldDaemon {
  listen(): Promise<void>;
  stopped(): Promise<void>;
  stop(): void;
  close(): Promise<void>;
}

type DaemonCommand = "serve" | "job" | "jobs" | "cancel" | "status" | "stop";

/** The daemon's state, or undefined when nothing answers its socket. */
export async function probeAssistant(
  assistant: Pick<HeldAssistant<never, never, never>, "area" | "version" | "socket">,
  config: Config,
): Promise<DaemonState | undefined> {
  try {
    const reply = await requestAssistant<StatusReply>(
      assistant.area,
      { kind: "status", version: assistant.version },
      { socketPath: assistant.socket(config) },
    );
    return reply.kind === "status"
      ? { browserOpen: reply.browserOpen, signedIn: reply.signedIn, challenged: reply.challenged }
      : undefined;
  } catch {
    return undefined;
  }
}

/** The commands that only talk to, start, or stop the daemon, the same for every assistant. */
export function daemonCommands<Prompt, Stored, Reply>(
  assistant: HeldAssistant<Prompt, Stored, Reply>,
): Record<DaemonCommand, CommandDefinition> {
  const { area, version } = assistant;
  const title = areaTitles[area];
  const clientOf = (config: Config): { socketPath: string } => ({ socketPath: assistant.socket(config) });

  async function startInBackground(config: Config, writeLine: (message: string) => void): Promise<CommandOutcome> {
    await mkdir(config.dataRoot, { recursive: true, mode: dataDirectoryMode });
    const logPath = join(config.dataRoot, assistant.logName);
    const started = await startBackgroundDaemon({
      launcherPath: resolve(process.argv[1] ?? ""),
      logPath,
      area,
      probe: () => probeAssistant(assistant, config),
    });
    writeLine(
      started.spawned ? `${title} is running in the background. Log: ${logPath}` : `${title} is already running.`,
    );
    if (!started.browserOpen) {
      writeLine(
        `The running ${title} session has lost its browser window and cannot answer a prompt. ` +
          `Restart it: mini-edith ${area} stop && mini-edith ${area} serve`,
      );
    } else if (started.challenged) {
      writeLine(assistant.challenged);
    } else if (!started.signedIn) {
      writeLine(`${title} is not signed in. Stop it and sign in: mini-edith ${area} stop && mini-edith ${area} auth`);
    }
    writeLine(`Prompt with: mini-edith ${area} prompt "<text>"`);
    writeLine(`Stop with: mini-edith ${area} stop`);
    return handled;
  }

  const serve: CommandDefinition = {
    usage: `mini-edith ${area} serve [--foreground]`,
    output: false,
    async execute({ config, writeLine, logger }, args) {
      validateOptions(args, ["foreground"]);
      if (args.positionals.length > 0) throw new Error(`${title} serve accepts no arguments`);
      if (!booleanFlag(args, "foreground", `${title} serve`)) return startInBackground(config, writeLine);

      const { browser, daemon } = assistant.open(config, logger);
      await browser.start();
      browser.onWindowLost(() => {
        writeLine(`The ${title} browser window was closed. Stopping the session.`);
        daemon.stop();
      });
      if (!(await browser.started())) daemon.stop();
      await daemon.listen();
      writeLine(`${title} is listening on ${assistant.socket(config)}`);
      writeLine(
        (await browser.signedIn())
          ? `${title} is signed in and ready.`
          : `${title} is not signed in; prompts will fail. Stop it and run: mini-edith ${area} auth`,
      );
      writeLine(`Prompt from another terminal: mini-edith ${area} prompt "<text>"`);
      writeLine(`Stop with Ctrl-C, or: mini-edith ${area} stop`);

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
      writeLine(`${title} session closed.`);
      return handled;
    },
  };

  const job: CommandDefinition = {
    usage: `mini-edith ${area} job <id> [--wait] [--timeout 300]`,
    async execute(context, args) {
      validateOptions(args, ["wait", "timeout", "json", "columns"]);
      const id = jobIdArgument(args, `${title} job`);
      const wait = booleanFlag(args, "wait", `${title} job`);
      const seconds = waitSeconds(args);
      const client = clientOf(context.config);
      let record: JobRecord<Stored, Reply>;
      try {
        record = wait
          ? await assistant.jobs.wait(id, {
              client,
              timeoutMs: seconds * 1_000,
            })
          : await assistant.jobs.read(id, client);
      } catch (error) {
        return waitTimedOut(context, error);
      }
      if (!isFinalJobState(record.state)) return pendingOutcome(args, record);
      return assistant.outcome(args, record.id, settledReply(area, record));
    },
  };

  const jobs: CommandDefinition = {
    usage: `mini-edith ${area} jobs [--limit 20]`,
    defaultColumns: jobListColumns,
    async execute({ config }, args) {
      validateOptions(args, ["limit", "json", "columns"]);
      if (args.positionals.length > 0) throw new Error(`${title} jobs accepts no arguments`);
      const limit = integerOption(args, "limit", defaultJobListLimit, maxJobListLimit);
      const listed = await assistant.jobs.list(limit, clientOf(config));
      const now = Date.now();
      return output(listed.map((entry) => jobRow(entry, now)));
    },
  };

  const cancel: CommandDefinition = {
    usage: `mini-edith ${area} cancel <id>`,
    async execute({ config }, args) {
      validateOptions(args, ["json", "columns"]);
      const id = jobIdArgument(args, `${title} cancel`);
      const record = await assistant.jobs.cancel(id, clientOf(config));
      if (args.output === "json") return output({ job: record.id, state: record.state });
      return output(`Job ${record.id} ${record.state}.`);
    },
  };

  const status: CommandDefinition = {
    usage: `mini-edith ${area} status`,
    defaultColumns: [
      "running",
      "browserOpen",
      ...(assistant.reportsHeadless ? ["headless"] : []),
      "signedIn",
      "challenged",
      "busy",
      "queued",
      "job",
      "pid",
      "uptimeSeconds",
    ],
    async execute({ config }, args) {
      validateOptions(args, ["json", "columns"]);
      if (args.positionals.length > 0) throw new Error(`${title} status accepts no arguments`);
      let reply: StatusReply | ErrorReply;
      try {
        reply = await requestAssistant<StatusReply>(area, { kind: "status", version }, clientOf(config));
      } catch {
        return output({
          running: false,
          browserOpen: false,
          ...(assistant.reportsHeadless ? { headless: "" } : {}),
          signedIn: false,
          challenged: false,
          busy: false,
          queued: 0,
          job: "",
          pid: "",
          uptimeSeconds: "",
        });
      }
      if (reply.kind !== "status") throw new Error(reply.message);
      return output({
        running: true,
        browserOpen: reply.browserOpen,
        ...(assistant.reportsHeadless ? { headless: reply.headless ?? "" } : {}),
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
    usage: `mini-edith ${area} stop [--force]`,
    output: false,
    async execute(context, args) {
      const { config, writeLine } = context;
      validateOptions(args, ["force"]);
      if (args.positionals.length > 0) throw new Error(`${title} stop accepts no arguments`);
      const force = booleanFlag(args, "force", `${title} stop`);
      let reply: { kind: "stop" } | ErrorReply;
      try {
        reply = await requestAssistant<{ kind: "stop" }>(
          area,
          { kind: "stop", version, ...(force ? { force: true } : {}) },
          clientOf(config),
        );
      } catch (error) {
        writeLine(error instanceof Error ? error.message : String(error));
        return handled;
      }
      if (reply.kind === "stop") {
        writeLine(`${title} session stopping.`);
        return handled;
      }
      if (reply.code === "BUSY") {
        // A refusal to drop a running turn, not a daemon that cannot be reached: signalling it would do what --force asks.
        writeLine(reply.message);
        context.setExitCode(1);
        return handled;
      }
      writeLine(reply.message);
      const stopped = await stopHeldDaemon({ lockDirectory: profileLockDirectory(assistant.profile(config)) });
      if (stopped.outcome === "unknown") {
        writeLine(`Its process could not be identified. Find it with: ps ax | grep "mini-edith.* ${area} serve"`);
      } else if (stopped.outcome === "gone") {
        writeLine(`Its process (pid ${stopped.pid}) is already gone.`);
      } else {
        writeLine(`Stopped it by signalling pid ${stopped.pid} instead.`);
      }
      return handled;
    },
  };

  return { serve, job, jobs, cancel, status, stop };
}
