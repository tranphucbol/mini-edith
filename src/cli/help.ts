import { findTool, toolRegistry } from "./registry.ts";
import type { ParsedArgs } from "./args.ts";
import type { CommandDefinition, ToolDefinition } from "./types.ts";

const header = "mini-edith - ChatGPT, Gemini, and Perplexity from the terminal";

/** Shape what a command prints, so they belong only on a page whose command prints something. */
const outputOptions = [
  "  --json                 Print machine-readable JSON",
  "  --columns <a,b,...>    Select and order table columns",
];
/** Stripped by the parser before any command validates its options, so they are accepted everywhere. */
const debugOptions = [
  "  --debug[=<mode>]       Record action latency: none, direct (default), file, both",
  "  --debug-level=<level>  How much is recorded: error, warn, info, debug (default), trace",
];
/** `--version` belongs to the overview alone; a scoped page lists only what its own command takes. */
const scopedOptions = ["Options:", ...outputOptions, ...debugOptions];

/**
 * Every help page is built from the registry alone, so `--help` still answers before configuration, the
 * browser, or the settings file is touched; see docs/decisions/006_scoped_help.md.
 */
export function generateHelpFor(registry: readonly ToolDefinition[], args: ParsedArgs): string {
  const target = helpTarget(args);
  if (!target.area) return generateHelp(registry);

  const tool = findTool(registry, target.area);
  // A typo is not swallowed by a help page: it fails exactly as it would have during dispatch.
  if (!tool) throw new Error(`Unknown command: ${target.area}`);
  if (!target.command) return generateToolHelp(tool);

  // Object.hasOwn, so an inherited name such as `constructor` is not mistaken for a command.
  const command = Object.hasOwn(tool.commands, target.command) ? tool.commands[target.command] : undefined;
  if (!command) return generateToolHelp(tool);
  return generateCommandHelp(tool, target.command, command, target.rest);
}

export function isHelpRequest(args: ParsedArgs): boolean {
  return args.area === "help" || args.area === "--help" || args.options.help === true || args.command === "help";
}

/** The area table, the sign-in path, and the settings that belong to no single area. */
export function generateHelp(registry: readonly ToolDefinition[] = toolRegistry): string {
  const width = Math.max(...registry.map((tool) => tool.area.length)) + "mini-edith ".length;
  const lines = [
    header,
    "",
    "Usage:",
    "  mini-edith <area> <command> [options]",
    "  mini-edith <area> --help              Every command in one area",
    "  mini-edith <area> <command> --help    Usage for one command",
    "",
    "Areas:",
    ...registry.map((tool) => `  ${`mini-edith ${tool.area}`.padEnd(width)}  ${tool.summary ?? tool.title}`),
    "",
    "Authentication:",
  ];

  for (const tool of registry) {
    for (const command of Object.values(tool.commands)) {
      if (!command.authentication) continue;
      for (const usage of usageLines(command)) lines.push(`  ${usage}`);
    }
  }

  lines.push(
    "",
    ...scopedOptions,
    "  --version              Print the version and exit",
    "",
    "Settings file (optional, defaults to ~/.config/mini-edith.jsonc, or $XDG_CONFIG_HOME/mini-edith.jsonc, or $MINI_EDITH_CONFIG):",
    '  debug           "none", "direct", "file", or "both" (default "none") - where debug records go',
    '  debugLevel      "error", "warn", "info", "debug" (default), or "trace" - how much is recorded',
    "  browser         executablePath or channel naming the browser that opens the profiles",
    "  fingerprint     false stops naming mini-edith and its version in the User-Agent of its own requests (default true)",
    "",
    "Environment:",
    "  MINI_EDITH_DATA_HOME, MINI_EDITH_CONFIG",
    "",
  );
  return lines.join("\n");
}

export function generateToolHelp(tool: ToolDefinition): string {
  const lines = [`mini-edith ${tool.area} - ${tool.summary ?? tool.title}`];
  if (tool.aliases?.length) lines.push(`Alias: ${tool.aliases.join(", ")}`);
  lines.push("", "Commands:");
  for (const command of Object.values(tool.commands)) {
    for (const usage of usageLines(command)) lines.push(`  ${usage}`);
  }
  lines.push("", ...optionsFor(Object.values(tool.commands)));
  lines.push(
    "",
    "More:",
    ...more([
      [`mini-edith ${tool.area} <command> --help`, "Usage for one command"],
      ["mini-edith --help", "Every area and the global options"],
    ]),
    "",
  );
  return lines.join("\n");
}

export function generateCommandHelp(
  tool: ToolDefinition,
  name: string,
  command: CommandDefinition,
  rest: readonly string[],
): string {
  const usages = narrowUsage(usageLines(command), `mini-edith ${tool.area} ${name}`, rest);
  return [
    `mini-edith ${tool.area} ${name} - ${tool.title}`,
    "",
    "Usage:",
    ...usages.map((usage) => `  ${usage}`),
    "",
    ...optionsFor([command]),
    "",
    "More:",
    `  mini-edith ${tool.area} --help    Every ${tool.title} command`,
    "",
  ].join("\n");
}

/**
 * A command that returns `handled` rejects `--json` and `--columns`, so listing them on a page whose
 * commands all return `handled` would document an error; see docs/decisions/006_scoped_help.md.
 */
function optionsFor(commands: readonly CommandDefinition[]): string[] {
  const shapesOutput = commands.some((command) => command.output !== false);
  return ["Options:", ...(shapesOutput ? outputOptions : []), ...debugOptions];
}

function more(entries: readonly (readonly [string, string])[]): string[] {
  const width = Math.max(...entries.map(([label]) => label.length));
  return entries.map(([label, description]) => `  ${label.padEnd(width)}    ${description}`);
}

/**
 * `mini-edith chatgpt sessions remove --help` narrows the `sessions` variants to the one asked for, and
 * keeps all of them when nothing matches, so a mistyped subcommand still shows what is available.
 */
function narrowUsage(usages: readonly string[], prefix: string, rest: readonly string[]): readonly string[] {
  if (rest.length === 0) return usages;
  const wanted = `${prefix} ${rest.join(" ")}`;
  const narrowed = usages.filter((usage) => usage.startsWith(wanted));
  return narrowed.length > 0 ? narrowed : usages;
}

function usageLines(command: CommandDefinition): readonly string[] {
  return typeof command.usage === "string" ? [command.usage] : command.usage;
}

/**
 * The three shapes a help request arrives in - `mini-edith help <area> <command>`, `mini-edith <area> help
 * <command>`, and `mini-edith <area> <command> --help` - reduced to the same triple.
 */
function helpTarget(args: ParsedArgs): { area: string; command: string; rest: readonly string[] } {
  if (args.area === "help" || args.area === "--help") {
    return { area: args.command, command: args.positionals[0] ?? "", rest: args.positionals.slice(1) };
  }
  if (args.command === "help") {
    return { area: args.area, command: args.positionals[0] ?? "", rest: args.positionals.slice(1) };
  }
  return { area: args.area, command: args.command, rest: args.positionals };
}
