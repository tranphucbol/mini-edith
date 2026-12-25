import type { ParsedArgs } from "./args.ts";
import type { Config } from "@/core/config.ts";
import type { Logger } from "@/core/debug.ts";

export interface ToolContext {
  config: Config;
  writeLine: (message: string) => void;
  /** Standard error, for notices that must stay out of a command's output. */
  writeError: (message: string) => void;
  /** Absent unless debug is on. A record's message is a static string; see docs/decisions/009. */
  logger?: Logger;
  /** The caller's working directory, which a relative path in an option resolves against. */
  cwd: string;
  /** Sets the caller's exit code without failing the command, as a partly failed batch does. */
  setExitCode(code: number): void;
}

export type CommandOutcome = { kind: "output"; value: unknown } | { kind: "handled" };

export interface CommandDefinition {
  usage: string | readonly string[];
  defaultColumns?: readonly string[];
  authentication?: boolean;
  /**
   * False for a command that returns `handled` rather than a value. Such a command rejects `--json` and
   * `--columns`, so its help page must not advertise them; see docs/decisions/006_scoped_help.md.
   */
  output?: boolean;
  execute(context: ToolContext, args: ParsedArgs): Promise<CommandOutcome>;
}

export interface ToolDefinition {
  area: string;
  aliases?: readonly string[];
  title: string;
  /** One line for the area table in `mini-edith --help`; falls back to the title when absent. */
  summary?: string;
  commands: Readonly<Record<string, CommandDefinition>>;
  unknownCommand: CommandDefinition;
}

export function output(value: unknown): CommandOutcome {
  return { kind: "output", value };
}

export const handled: CommandOutcome = { kind: "handled" };
