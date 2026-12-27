import { describe, expect, test } from "bun:test";
import {
  generateHelp,
  generateVersionBanner,
  runApplication,
  type ApplicationDependencies,
} from "@/cli/application.ts";
import type { ToolDefinition } from "@/cli/types.ts";
import { dependencies, testConfig } from "./harness.ts";

const help = `mini-edith - ChatGPT, Gemini, and Perplexity from the terminal

Usage:
  mini-edith <area> <command> [options]
  mini-edith <area> --help              Every command in one area
  mini-edith <area> <command> --help    Usage for one command

Areas:
  mini-edith chatgpt     Prompt ChatGPT with web search, collect its citations, and generate images
  mini-edith gemini      Prompt Gemini with files and model choice, require Search grounding, and continue conversations
  mini-edith perplexity  Prompt Perplexity and get its answer with numbered sources, and continue conversations

Authentication:
  mini-edith chatgpt serve [--foreground]
  mini-edith gemini auth [--refresh]
  mini-edith perplexity auth [--refresh]

Options:
  --json                 Print machine-readable JSON
  --columns <a,b,...>    Select and order table columns
  --debug[=<mode>]       Record action latency: none, direct (default), file, both
  --debug-level=<level>  How much is recorded: error, warn, info, debug (default), trace
  --version              Print the version and exit

Settings file (optional, defaults to ~/.config/mini-edith.jsonc, or $XDG_CONFIG_HOME/mini-edith.jsonc, or $MINI_EDITH_CONFIG):
  debug           "none", "direct", "file", or "both" (default "none") - where debug records go
  debugLevel      "error", "warn", "info", "debug" (default), or "trace" - how much is recorded
  browser         executablePath or channel naming the browser that opens the profiles
  fingerprint     false stops naming mini-edith and its version in the User-Agent of its own requests (default true)

Environment:
  MINI_EDITH_DATA_HOME, MINI_EDITH_CONFIG
`;

describe("global command behavior", () => {
  test("generates the overview help byte for byte", () => {
    expect(generateHelp()).toBe(help);
  });

  for (const argv of [[], ["help"], ["--help"], ["--version", "extra"]]) {
    test(`handles ${argv.join(" ") || "no arguments"} without runtime dependencies`, async () => {
      const lines: string[] = [];
      await runApplication(argv, {
        loadConfig: () => {
          throw new Error("must not load config");
        },
        writeLine: (line) => lines.push(line),
      });
      expect(lines).toEqual([help]);
    });
  }

  // One bare line, so a script can compare it; see docs/decisions/005_version_banner.md.
  test("handles only the exact --version invocation as version", async () => {
    const lines: string[] = [];
    await runApplication(["--version"], {
      version: "9.8.7",
      loadConfig: () => {
        throw new Error("must not load config");
      },
      writeLine: (line) => lines.push(line),
    });
    expect(lines).toEqual(["9.8.7"]);
  });

  for (const argv of [["version"], ["version", "extra"]]) {
    test(`prints the banner for ${argv.join(" ")} without runtime dependencies`, async () => {
      const lines: string[] = [];
      await runApplication(argv, {
        version: "9.8.7",
        loadConfig: () => {
          throw new Error("must not load config");
        },
        loadSettings: () => {
          throw new Error("must not load settings");
        },
        writeLine: (line) => lines.push(line),
      });
      expect(lines).toEqual(["mini-edith 9.8.7\n\nEven Dead, I'm The Hero"]);
    });
  }

  test("falls back to an unknown version in the banner", () => {
    expect(generateVersionBanner()).toBe("mini-edith unknown\n\nEven Dead, I'm The Hero");
  });

  test("rejects an unknown area before it loads the configuration", async () => {
    await expect(
      runApplication(
        ["unknown"],
        dependencies({
          loadConfig: () => {
            throw new Error("must not load config");
          },
        }),
      ),
    ).rejects.toThrow("Unknown command: unknown");
  });

  for (const command of ["constructor", "toString", "__proto__"]) {
    test(`treats inherited property ${command} as an unknown command`, async () => {
      await expect(runApplication(["chatgpt", command], dependencies())).rejects.toThrow(
        `Unknown ChatGPT command: ${command}`,
      );
      await expect(runApplication(["gemini", command], dependencies())).rejects.toThrow(
        `Unknown Gemini command: ${command}`,
      );
      await expect(runApplication(["perplexity", command], dependencies())).rejects.toThrow(
        `Unknown Perplexity command: ${command}`,
      );
    });
  }

  test("dispatches a fixture tool supplied through the registry", async () => {
    const lines: string[] = [];
    const fixture: ToolDefinition = {
      area: "fixture",
      aliases: ["fx"],
      title: "Fixture",
      commands: {
        inspect: {
          usage: "mini-edith fixture inspect",
          async execute({ writeLine }) {
            writeLine("fixture ran");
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
    await runApplication(
      ["fx", "inspect"],
      dependencies({ registry: [fixture], writeLine: (line) => lines.push(line) }),
    );
    expect(lines).toEqual(["fixture ran"]);
  });

  test("prints action timings to standard error without changing command output", async () => {
    const output: unknown[][] = [];
    const errors: string[] = [];
    const times = [0, 10, 12, 20, 60, 62, 64, 75];

    await runApplication(
      ["fixture", "inspect", "--debug", "--json"],
      dependencies({
        registry: [fixtureTool()],
        renderOutput: (...args) => output.push(args),
        writeError: (line) => errors.push(line),
        now: () => times.shift() as number,
      }),
    );

    expect(output).toEqual([[{ status: "ok" }, true, undefined]]);
    expect(errors).toEqual([
      "[debug] config.load: 2.0 ms",
      "[debug] command fixture inspect: 40.0 ms",
      "[debug] output.render: 2.0 ms",
      "[debug] total: 75.0 ms",
    ]);
  });

  function fixtureTool(): ToolDefinition {
    return {
      area: "fixture",
      title: "Fixture",
      commands: {
        inspect: {
          usage: "mini-edith fixture inspect",
          async execute() {
            return { kind: "output", value: { status: "ok" } };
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
  }

  /** Records what a run wrote to `debug.log`, without ever opening one. */
  function fakeDebugFileSystem() {
    let written = "";
    const opens: string[] = [];
    return {
      fileSystem: {
        size: () => 0,
        ensureDirectory: () => undefined,
        rename: () => undefined,
        open: (path: string) => {
          opens.push(path);
          return 3;
        },
        write: (_handle: number, text: string) => {
          written += text;
        },
        close: () => undefined,
      },
      opens: () => opens,
      lines: () => written.split("\n").filter(Boolean),
    };
  }

  function debugRun(argv: string[], overrides: ApplicationDependencies = {}) {
    const errors: string[] = [];
    const file = fakeDebugFileSystem();
    const run = runApplication(["fixture", "inspect", ...argv], {
      registry: [fixtureTool()],
      loadConfig: () => testConfig,
      loadSettings: () => ({ debug: "none" }),
      writeError: (line) => errors.push(line),
      clock: () => Date.parse("2026-08-13T09:14:02.881Z"),
      randomId: () => "7f3a9c21",
      version: "9.8.7",
      debugFileSystem: file.fileSystem,
      ...overrides,
    });
    return { run, errors, file };
  }

  test("writes nothing anywhere in none mode", async () => {
    const { run, errors, file } = debugRun(["--debug=none"]);
    await run;
    expect(errors).toEqual([]);
    expect(file.opens()).toEqual([]);
  });

  test("writes every line to standard error in direct mode and never opens a file", async () => {
    const { run, errors, file } = debugRun(["--debug"]);
    await run;
    expect(errors.at(-1)).toStartWith("[debug] total:");
    expect(errors.every((line) => line.startsWith("[debug]"))).toBe(true);
    expect(file.opens()).toEqual([]);
  });

  test("writes records only to the file in file mode", async () => {
    const { run, errors, file } = debugRun(["--debug=file"]);
    await run;

    expect(errors).toEqual([]);
    expect(file.lines()[0]).toBe("2026-08-13 09:14:02.881 7f3a9c21 --- mini-edith 9.8.7 fixture inspect (UTC)");
    expect(file.lines().at(-1)).toStartWith("2026-08-13 09:14:02.881 7f3a9c21 === ok, total:");
    expect(file.lines().some((line) => line.includes("command fixture inspect:"))).toBe(true);
    for (const line of file.lines()) expect(line).toContain(" 7f3a9c21 ");
  });

  test("writes both sinks in both mode", async () => {
    const { run, errors, file } = debugRun(["--debug=both"]);
    await run;

    expect(errors.some((line) => line.includes("trace 7f3a9c21 ->"))).toBe(false);
    expect(errors.some((line) => line.startsWith("[debug] command fixture inspect:"))).toBe(true);
    expect(file.lines().some((line) => line.includes("command fixture inspect:"))).toBe(true);
  });

  test("names the failure in the end record when the command threw", async () => {
    const { run, file } = debugRun(["--debug=file"], { registry: [] });
    await expect(run).rejects.toThrow("Unknown command: fixture");
    expect(file.lines().at(-1)).toStartWith("2026-08-13 09:14:02.881 7f3a9c21 === failed, total:");
    // The reason the user saw, kept for the case the file exists for: a failure not reproducible later.
    expect(file.lines().some((line) => line.includes("error command.error reason=Unknown command: fixture"))).toBe(
      true,
    );
  });

  test("adds trace records only at --debug-level=trace", async () => {
    const tracing: ToolDefinition = {
      ...fixtureTool(),
      commands: {
        inspect: {
          usage: "mini-edith fixture inspect",
          async execute({ logger }) {
            logger?.log({ level: "trace", message: "fixture.detail", fields: { step: 1 } });
            logger?.log({ level: "warn", message: "fixture.degraded" });
            return { kind: "output", value: { status: "ok" } };
          },
        },
      },
    };

    const quiet = debugRun(["--debug"], { registry: [tracing] });
    await quiet.run;
    expect(quiet.errors.some((line) => line.includes("fixture.detail"))).toBe(false);
    expect(quiet.errors).toContain("[debug] warn fixture.degraded");

    const verbose = debugRun(["--debug", "--debug-level=trace"], { registry: [tracing] });
    await verbose.run;
    expect(verbose.errors).toContain("[debug] trace fixture.detail step=1");

    // A warning is above the default, so it survives a level that suppresses every timing.
    const quietest = debugRun(["--debug", "--debug-level=warn"], { registry: [tracing] });
    await quietest.run;
    expect(quietest.errors).toEqual(["[debug] warn fixture.degraded"]);
  });

  test("reads the level from the settings file when no flag names one", async () => {
    const { run, errors } = debugRun([], {
      loadSettings: () => ({ debug: "direct", debugLevel: "warn" }),
    });
    await run;
    expect(errors).toEqual([]);
  });

  test("enables debug timing from settings.debug without --debug", async () => {
    const errors: string[] = [];
    await runApplication(["fixture", "inspect"], {
      registry: [fixtureTool()],
      loadSettings: () => ({ debug: "direct" }),
      writeError: (line) => errors.push(line),
    });
    expect(errors.some((line) => line.startsWith("[debug]"))).toBe(true);
  });

  test("lets an explicit --debug=none override a settings default", async () => {
    const errors: string[] = [];
    await runApplication(["fixture", "inspect", "--debug=none"], {
      registry: [fixtureTool()],
      loadSettings: () => ({ debug: "direct" }),
      writeError: (line) => errors.push(line),
    });
    expect(errors).toEqual([]);
  });

  // A boolean cannot say which mode it means, so it is refused with the modes named rather than
  // silently interpreted.
  for (const value of ["--debug=false", "--debug=true", "--debug=bogus"]) {
    test(`rejects ${value} naming the four modes`, async () => {
      await expect(runApplication(["fixture", "inspect", value], { registry: [fixtureTool()] })).rejects.toThrow(
        '--debug must be one of "none", "direct", "file", "both"',
      );
    });
  }

  test("keeps a bare --debug working when no settings default is set", async () => {
    const errors: string[] = [];
    await runApplication(["fixture", "inspect", "--debug"], {
      registry: [fixtureTool()],
      loadSettings: () => ({ debug: "none" }),
      writeError: (line) => errors.push(line),
    });
    expect(errors.some((line) => line.startsWith("[debug]"))).toBe(true);
  });

  test("propagates a malformed settings file as the command's failure before any dispatch", async () => {
    let executed = false;
    const fixture: ToolDefinition = {
      area: "fixture",
      title: "Fixture",
      commands: {
        inspect: {
          usage: "mini-edith fixture inspect",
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
    await expect(
      runApplication(["fixture", "inspect"], {
        ...dependencies(),
        registry: [fixture],
        loadSettings: () => {
          throw new Error('/home/tester/.config/mini-edith.jsonc: unknown key "nope"');
        },
      }),
    ).rejects.toThrow('unknown key "nope"');
    expect(executed).toBe(false);
  });
});
