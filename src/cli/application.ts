import { parseArgs, stringListOption, type ParsedArgs } from "./args.ts";
import { loadConfig as loadConfigFromEnvironment, type Config } from "@/core/config.ts";
import { resolveDataRoot } from "@/core/data-root.ts";
import {
  DebugTimer,
  defaultLogLevel,
  failureOutcome,
  failureReason,
  standardErrorSink,
  successOutcome,
  type DebugSink,
} from "@/core/debug.ts";
import { createTraceId, DebugFileSink, type DebugFileSystem } from "@/core/debug-file.ts";
import { setFingerprintEnabled } from "@/core/http/fingerprint.ts";
import { loadSettings as loadSettingsFromFile, type Settings } from "@/core/settings.ts";
import { printOutput } from "@/output.ts";
import { generateHelpFor, isHelpRequest } from "./help.ts";
import { findTool, toolRegistry } from "./registry.ts";
import type { CommandDefinition, ToolContext, ToolDefinition } from "./types.ts";

export interface ApplicationDependencies {
  version?: string;
  registry?: readonly ToolDefinition[];
  /** Injected so tests never reach a real data root; see docs/decisions/003_xdg_data_layout.md. */
  loadConfig?: () => Config;
  /** Injected so tests never reach a real settings file; see docs/decisions/004_user_settings.md. */
  loadSettings?: () => Settings;
  writeLine?: (message: string) => void;
  writeError?: (message: string) => void;
  renderOutput?: typeof printOutput;
  now?: () => number;
  /** Wall clock for `debug.log` timestamps, separate from the monotonic clock durations use. */
  clock?: () => number;
  /** The per-invocation trace id, injected so no test depends on randomness. */
  randomId?: () => string;
  /** Injected so no test writes a real debug log; see docs/decisions/009_debug_channel_modes_and_records.md. */
  debugFileSystem?: DebugFileSystem;
}

export async function runApplication(argv: string[], dependencies: ApplicationDependencies = {}): Promise<void> {
  const writeLine = dependencies.writeLine ?? console.log;
  const writeError = dependencies.writeError ?? console.error;
  if (argv.length === 1 && argv[0] === "--version") {
    writeLine(dependencies.version ?? "unknown");
    return;
  }
  if (argv[0] === "version") {
    writeLine(generateVersionBanner(dependencies.version));
    return;
  }

  const registry = dependencies.registry ?? toolRegistry;
  const args = parseArgs(argv);
  if (isHelpRequest(args)) {
    writeLine(generateHelpFor(registry, args));
    return;
  }

  const startedAt = dependencies.now?.() ?? performance.now();
  const settings = (dependencies.loadSettings ?? loadSettingsFromFile)();
  setFingerprintEnabled(settings.fingerprint !== false);
  const tool = findTool(registry, args.area);
  // The resolved command name and nothing else. Full argv is never recorded: a prompt is an operand.
  const area = tool?.area ?? args.area;
  const commandName = args.command ? `${area} ${args.command}` : area;
  const render = dependencies.renderOutput ?? printOutput;
  const timer = createDebugTimer(commandName, args, settings, startedAt, writeError, dependencies);
  const measure = <T>(action: string, operation: () => Promise<T>) =>
    timer ? timer.measure(action, operation) : operation();
  const measureSync = <T>(action: string, operation: () => T) =>
    timer ? timer.measureSync(action, operation) : operation();
  let completed = false;

  try {
    if (!tool) throw new Error(`Unknown command: ${args.area}`);
    const config = measureSync(
      "config.load",
      dependencies.loadConfig ?? (() => loadConfigFromEnvironment(process.env, undefined, settings)),
    );
    const command = commandFor(tool, args);
    const context: ToolContext = {
      config,
      writeLine,
      writeError,
      cwd: process.cwd(),
      setExitCode,
      logger: timer,
    };
    const outcome = await measure(`command ${commandName}`, () => command.execute(context, args));
    if (outcome.kind === "output") {
      measureSync("output.render", () => renderCommandOutput(command, args, outcome.value, render));
    }
    // The `finally` below cannot see whether the command threw, so the outcome is captured here.
    completed = true;
  } catch (error) {
    timer?.log({ level: "error", message: "command.error", fields: { reason: failureReason(error) } });
    throw error;
  } finally {
    timer?.finish(completed ? successOutcome : failureOutcome);
  }
}

function commandFor(tool: ToolDefinition, args: ParsedArgs): CommandDefinition {
  return Object.hasOwn(tool.commands, args.command) ? tool.commands[args.command] : tool.unknownCommand;
}

function setExitCode(code: number): void {
  process.exitCode = code;
}

/** Renders a command's value with its default columns, `--json`, and `--columns`. */
function renderCommandOutput(
  command: CommandDefinition,
  args: ParsedArgs,
  value: unknown,
  render: typeof printOutput,
): void {
  render(value, args.output === "json", stringListOption(args, "columns", command.defaultColumns));
}

/**
 * Resolves the mode and the level, builds the sinks the mode selects, and points the user at the file
 * when there is one. This is the only place sinks are composed; `core/debug.ts` and `core/debug-file.ts`
 * know nothing of settings or arguments.
 */
function createDebugTimer(
  commandName: string,
  args: ParsedArgs,
  settings: Settings,
  startedAt: number,
  writeError: (message: string) => void,
  dependencies: ApplicationDependencies,
): DebugTimer | undefined {
  const mode = args.debug ?? settings.debug;
  if (mode === "none") return undefined;

  const sinks: DebugSink[] = [];
  if (mode === "direct" || mode === "both") sinks.push(standardErrorSink(writeError));
  if (mode === "file" || mode === "both") {
    // Resolved without a Config: the timer exists before `config.load` is measured.
    const directory = resolveDataRoot();
    const traceId = (dependencies.randomId ?? createTraceId)();
    sinks.push(
      new DebugFileSink({
        directory,
        traceId,
        version: dependencies.version ?? "unknown",
        command: commandName,
        clock: dependencies.clock ?? (() => Date.now()),
        writeError,
        fileSystem: dependencies.debugFileSystem,
      }),
    );
  }
  return new DebugTimer(sinks, dependencies.now, startedAt, args.debugLevel ?? settings.debugLevel ?? defaultLogLevel);
}

/**
 * The human-facing counterpart to `--version`, which stays one bare machine-readable line; see
 * docs/decisions/005_version_banner.md.
 */
export function generateVersionBanner(version?: string): string {
  return [`mini-edith ${version ?? "unknown"}`, "", "Even Dead, I'm The Hero"].join("\n");
}

/** Re-exported so the help surface has one import path, whichever page a caller wants. */
export { generateHelp, generateHelpFor, generateToolHelp, isHelpRequest } from "./help.ts";
