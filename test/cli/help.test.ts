import { describe, expect, test } from "bun:test";
import { runApplication } from "@/cli/application.ts";
import { parseArgs } from "@/cli/args.ts";
import { generateHelp, generateHelpFor, isHelpRequest } from "@/cli/help.ts";
import { toolRegistry } from "@/cli/registry.ts";
import type { ToolDefinition } from "@/cli/types.ts";

function helpFor(argv: string[]): string {
  return generateHelpFor(toolRegistry, parseArgs(argv));
}

const geminiHelp = `mini-edith gemini - Prompt Gemini with files and model choice, require Search grounding, and continue conversations

Commands:
  mini-edith gemini auth [--refresh]
  mini-edith gemini serve [--foreground]
  mini-edith gemini prompt "<text>" [--model <name>] [--file <path>]... [--search]
          [--continue[=<id>]] [--session <name>] [--new] [--timeout 300] [--async]
  mini-edith gemini job <id> [--wait] [--timeout 300]
  mini-edith gemini jobs [--limit 20]
  mini-edith gemini cancel <id>
  mini-edith gemini models
  mini-edith gemini list [--limit 20]
  mini-edith gemini read <conversation-id> | mini-edith gemini read --session <name>
  mini-edith gemini sessions
  mini-edith gemini status
  mini-edith gemini stop [--force]
  mini-edith gemini profiles [--from <brave|chrome|edge|chromium>] [--dir <user-data-dir>]
  mini-edith gemini import-session --from <brave|chrome|edge|chromium> [--profile <name>]
          [--dir <user-data-dir>] --confirm

Options:
  --json                 Print machine-readable JSON
  --columns <a,b,...>    Select and order table columns
  --debug[=<mode>]       Record action latency: none, direct (default), file, both
  --debug-level=<level>  How much is recorded: error, warn, info, debug (default), trace

More:
  mini-edith gemini <command> --help    Usage for one command
  mini-edith --help                     Every area and the global options
`;

const readHelp = `mini-edith chatgpt read - ChatGPT

Usage:
  mini-edith chatgpt read <conversation-id|url> [--images <dir> [--force]] | mini-edith chatgpt read --session <name> [--images <dir> [--force]]

Options:
  --json                 Print machine-readable JSON
  --columns <a,b,...>    Select and order table columns
  --debug[=<mode>]       Record action latency: none, direct (default), file, both
  --debug-level=<level>  How much is recorded: error, warn, info, debug (default), trace

More:
  mini-edith chatgpt --help    Every ChatGPT command
`;

const importSessionHelp = `mini-edith gemini import-session - Gemini

Usage:
  mini-edith gemini import-session --from <brave|chrome|edge|chromium> [--profile <name>]
          [--dir <user-data-dir>] --confirm

Options:
  --json                 Print machine-readable JSON
  --columns <a,b,...>    Select and order table columns
  --debug[=<mode>]       Record action latency: none, direct (default), file, both
  --debug-level=<level>  How much is recorded: error, warn, info, debug (default), trace

More:
  mini-edith gemini --help    Every Gemini command
`;

describe("scoped help", () => {
  for (const argv of [[], ["help"], ["--help"], ["--json", "--help"]]) {
    test(`answers ${argv.join(" ") || "no arguments"} with the overview`, () => {
      expect(helpFor(argv)).toBe(generateHelp());
    });
  }

  test("lists every registered area exactly once, in registry order", () => {
    const areas = generateHelp()
      .split("\n\n")
      .find((section) => section.startsWith("Areas:"))
      ?.split("\n")
      .slice(1)
      .map((line) => line.trim().split(/\s{2,}/)[0]);
    expect(areas).toEqual(toolRegistry.map((tool) => `mini-edith ${tool.area}`));
  });

  test("keeps the overview shorter than the sum of its areas", () => {
    const scoped = toolRegistry.reduce((total, tool) => total + helpFor([tool.area, "--help"]).split("\n").length, 0);
    expect(generateHelp().split("\n").length).toBeLessThan(scoped);
  });

  for (const argv of [
    ["gemini", "--help"],
    ["gemini", "help"],
    ["help", "gemini"],
  ]) {
    test(`answers ${argv.join(" ")} with one area's commands`, () => {
      expect(helpFor(argv)).toBe(geminiHelp);
    });
  }

  for (const argv of [
    ["chatgpt", "read", "--help"],
    ["chatgpt", "help", "read"],
    ["help", "chatgpt", "read"],
  ]) {
    test(`answers ${argv.join(" ")} with one command's usage`, () => {
      expect(helpFor(argv)).toBe(readHelp);
    });
  }

  test("keeps a usage line's continuation, so --confirm is documented where it is read", () => {
    expect(helpFor(["gemini", "import-session", "--help"])).toBe(importSessionHelp);
  });

  test("resolves an alias to the area it names", () => {
    expect(helpFor(["gpt", "--help"])).toBe(helpFor(["chatgpt", "--help"]));
  });

  test("names the alias so the area help documents both spellings", () => {
    expect(helpFor(["chatgpt", "--help"])).toContain("Alias: gpt");
    expect(helpFor(["gemini", "--help"])).not.toContain("Alias:");
  });

  const variants: ToolDefinition = {
    area: "fixture",
    title: "Fixture",
    commands: {
      item: {
        usage: ["mini-edith fixture item list [--limit N]", "mini-edith fixture item get <id>"],
        async execute() {
          return { kind: "handled" };
        },
      },
    },
    unknownCommand: {
      usage: [],
      async execute() {
        throw new Error("unknown fixture command");
      },
    },
  };

  test("narrows a multi-variant command to the requested subcommand", () => {
    const narrowed = generateHelpFor([variants], parseArgs(["fixture", "item", "list", "--help"]));
    expect(narrowed).toContain("mini-edith fixture item list [--limit N]");
    expect(narrowed).not.toContain("mini-edith fixture item get");
  });

  test("keeps every variant when the subcommand matches none of them", () => {
    expect(generateHelpFor([variants], parseArgs(["fixture", "item", "bogus", "--help"]))).toBe(
      generateHelpFor([variants], parseArgs(["fixture", "item", "--help"])),
    );
  });

  test("falls back to the area when the command is unknown", () => {
    expect(helpFor(["gemini", "bogus", "--help"])).toBe(geminiHelp);
  });

  for (const command of ["constructor", "toString", "__proto__"]) {
    test(`treats inherited property ${command} as an unknown command`, () => {
      expect(helpFor(["gemini", command, "--help"])).toBe(geminiHelp);
    });
  }

  // A typo must not be swallowed by a help page that exits zero.
  for (const argv of [
    ["bogus", "--help"],
    ["help", "bogus"],
  ]) {
    test(`rejects ${argv.join(" ")} exactly as dispatch would`, () => {
      expect(() => helpFor(argv)).toThrow("Unknown command: bogus");
    });
  }

  test("recognizes every help spelling and nothing else", () => {
    for (const argv of [
      [],
      ["help"],
      ["--help"],
      ["chatgpt", "--help"],
      ["chatgpt", "help"],
      ["chatgpt", "prompt", "--help"],
    ]) {
      expect(isHelpRequest(parseArgs(argv))).toBe(true);
    }
    for (const argv of [["chatgpt", "list"], ["chatgpt", "read", "--session", "help"], ["version"]]) {
      expect(isHelpRequest(parseArgs(argv))).toBe(false);
    }
  });

  test("answers a scoped request without config, settings, or the command running", async () => {
    const lines: string[] = [];
    let executed = false;
    const fixture: ToolDefinition = {
      area: "fixture",
      title: "Fixture",
      commands: {
        inspect: {
          usage: "mini-edith fixture inspect <name>",
          async execute() {
            executed = true;
            return { kind: "handled" };
          },
        },
      },
      unknownCommand: {
        usage: [],
        async execute() {
          throw new Error("unknown fixture command");
        },
      },
    };

    await runApplication(["fixture", "inspect", "--help"], {
      registry: [fixture],
      loadConfig: () => {
        throw new Error("must not load config");
      },
      loadSettings: () => {
        throw new Error("must not load settings");
      },
      writeLine: (line) => lines.push(line),
    });

    expect(executed).toBe(false);
    expect(lines).toEqual([
      [
        "mini-edith fixture inspect - Fixture",
        "",
        "Usage:",
        "  mini-edith fixture inspect <name>",
        "",
        "Options:",
        "  --json                 Print machine-readable JSON",
        "  --columns <a,b,...>    Select and order table columns",
        "  --debug[=<mode>]       Record action latency: none, direct (default), file, both",
        "  --debug-level=<level>  How much is recorded: error, warn, info, debug (default), trace",
        "",
        "More:",
        "  mini-edith fixture --help    Every Fixture command",
        "",
      ].join("\n"),
    ]);
  });

  // `mini-edith gemini auth --json` fails with `Unknown option(s): --json`, so no page may advertise it for
  // a command that returns `handled`. --debug survives, the parser strips it before any command validates.
  for (const argv of [
    ["gemini", "auth", "--help"],
    ["chatgpt", "serve", "--help"],
    ["chatgpt", "stop", "--help"],
  ]) {
    test(`omits the output options from ${argv.join(" ")}`, () => {
      const page = helpFor(argv);
      expect(page).not.toContain("--json");
      expect(page).not.toContain("--columns");
      expect(page).toContain("  --debug[=<mode>] ");
    });
  }

  for (const argv of [
    ["chatgpt", "--help"],
    ["chatgpt", "prompt", "--help"],
    ["gemini", "--help"],
    ["gemini", "list", "--help"],
  ]) {
    test(`keeps the output options on ${argv.join(" ")}`, () => {
      expect(helpFor(argv)).toContain("--json");
    });
  }

  test("pins the commands that return handled, so a new one cannot advertise --json by default", () => {
    const handledCommands = toolRegistry.flatMap((tool) =>
      Object.entries(tool.commands)
        .filter(([, command]) => command.output === false)
        .map(([name]) => `${tool.area} ${name}`.trim()),
    );
    expect(handledCommands).toEqual([
      "chatgpt serve",
      "chatgpt stop",
      "gemini auth",
      "gemini serve",
      "gemini stop",
      "perplexity auth",
      "perplexity serve",
      "perplexity stop",
    ]);
  });

  test("falls back to the title when a tool declares no summary", () => {
    const fixture: ToolDefinition = {
      area: "fixture",
      title: "Fixture",
      commands: {},
      unknownCommand: {
        usage: [],
        async execute() {
          throw new Error("unknown fixture command");
        },
      },
    };
    expect(generateHelp([fixture])).toContain("mini-edith fixture  Fixture");
  });
});
