import { describe, expect, test } from "bun:test";
import {
  integerOption,
  parseArgs,
  repeatedOption,
  requiredOption,
  strictStringOption,
  stringListOption,
  validateOptions,
} from "@/cli/args.ts";

describe("parseArgs", () => {
  test("parses nested commands and options", () => {
    const result = parseArgs(["chatgpt", "list", "--offset", "20", "--limit=25", "--json"]);

    expect(result.area).toBe("chatgpt");
    expect(result.command).toBe("list");
    expect(result.options.offset).toBe("20");
    expect(result.options.limit).toBe("25");
    expect(result.output).toBe("json");
  });

  test("keeps a conversation URL as a positional argument", () => {
    const result = parseArgs(["chatgpt", "read", "https://chatgpt.com/c/abc"]);
    expect(result.positionals).toEqual(["https://chatgpt.com/c/abc"]);
  });

  // Without --wait in the boolean set, the job id becomes the flag's value and the command fails
  // asking for a job id.
  test("never lets --wait consume the job id after it", () => {
    const result = parseArgs(["gemini", "job", "--wait", "j_0000000000000001"]);

    expect(result.positionals).toEqual(["j_0000000000000001"]);
    expect(result.options.wait).toBe(true);
  });

  // `--confirm` is the safety flag. Without the boolean entry, an operand after it becomes the flag's
  // value and disappears.
  test("never lets --confirm consume the argument after it", () => {
    const result = parseArgs(["gemini", "import-session", "--confirm", "extra"]);

    expect(result.positionals).toEqual(["extra"]);
    expect(result.options.confirm).toBe(true);
  });

  test("never lets a prompt switch consume the prompt after it", () => {
    for (const option of ["archive", "continue", "new", "no-search", "force"]) {
      expect(parseArgs(["chatgpt", "prompt", `--${option}`, "how do I"])).toMatchObject({
        positionals: ["how do I"],
        options: { [option]: true },
      });
    }
  });

  test("passes everything after a bare -- through as positionals, options included", () => {
    const result = parseArgs(["chatgpt", "prompt", "--", "--debug", "is", "a", "flag"]);

    expect(result.command).toBe("prompt");
    expect(result.positionals).toEqual(["--debug", "is", "a", "flag"]);
    expect(result.options).toEqual({});
    expect(result.debug).toBeUndefined();
  });

  test("accepts boolean options before commands", () => {
    const result = parseArgs(["--json", "chatgpt", "read", "abc"]);
    expect(result.area).toBe("chatgpt");
    expect(result.command).toBe("read");
    expect(result.positionals).toEqual(["abc"]);
    expect(result.output).toBe("json");
  });

  test("parses debug as a global option", () => {
    const result = parseArgs(["--debug", "chatgpt", "jobs"]);

    expect(result.debug).toBe("direct");
    expect(result.options.debug).toBeUndefined();
    expect(() => validateOptions(result, [])).not.toThrow();
  });

  // The reason `--debug` is equals-only: a space-separated value would read `gemini` as the mode.
  test("never lets --debug consume the argument after it", () => {
    const result = parseArgs(["--debug", "gemini", "status"]);

    expect(result.area).toBe("gemini");
    expect(result.command).toBe("status");
    expect(result.debug).toBe("direct");
  });

  test("parses an explicit debug mode and level", () => {
    const result = parseArgs(["--debug=file", "--debug-level=trace", "gemini", "status"]);

    expect(result.debug).toBe("file");
    expect(result.debugLevel).toBe("trace");
    expect(result.options["debug-level"]).toBeUndefined();
    expect(() => validateOptions(result, [])).not.toThrow();
  });

  test("rejects a debug mode and a level outside their sets", () => {
    expect(() => parseArgs(["--debug=true", "gemini", "status"])).toThrow(
      '--debug must be one of "none", "direct", "file", "both" (was true — use "direct")',
    );
    expect(() => parseArgs(["--debug-level=chatty", "gemini", "status"])).toThrow(
      '--debug-level must be one of "error", "warn", "info", "debug", "trace"',
    );
    // Equals-only, so a space-separated level arrives as `true` rather than eating the area.
    expect(() => parseArgs(["--debug-level", "trace", "gemini", "status"])).toThrow("--debug-level must be one of");
  });
});

describe("option validation", () => {
  test("rejects missing required options", () => {
    expect(() => requiredOption(parseArgs(["chatgpt", "image"]), "out")).toThrow("Missing required option --out");
  });

  test("bounds integer options", () => {
    const args = parseArgs(["chatgpt", "list", "--limit", "5001"]);
    expect(() => integerOption(args, "limit", 200, 5000)).toThrow("--limit must be an integer between 1 and 5000");
  });

  test("rejects valueless integer options", () => {
    const args = parseArgs(["chatgpt", "list", "--limit"]);
    expect(() => integerOption(args, "limit", 200, 5000)).toThrow("--limit must be an integer between 1 and 5000");
  });

  test("parses and deduplicates comma-separated options", () => {
    const args = parseArgs(["chatgpt", "list", "--columns", "id, title,id,updated"]);
    expect(stringListOption(args, "columns")).toEqual(["id", "title", "updated"]);
  });

  // A repeated --file keeps every value; any other repeated option still keeps only its last.
  test("keeps every value of a repeatable option", () => {
    const args = parseArgs(["gemini", "prompt", "--file", "a.pdf", "--file=b.pdf", "--timeout", "1", "--timeout", "2"]);
    expect(repeatedOption(args, "file")).toEqual(["a.pdf", "b.pdf"]);
    expect(repeatedOption(args, "missing")).toEqual([]);
    expect(args.options.timeout).toBe("2");
    expect(() => repeatedOption(parseArgs(["gemini", "prompt", "--file"]), "file")).toThrow("--file requires a value");
  });

  test("rejects valueless comma-separated options", () => {
    const args = parseArgs(["chatgpt", "list", "--columns"]);
    expect(() => stringListOption(args, "columns")).toThrow("--columns requires a comma-separated list");
  });

  test("rejects valueless strict string options", () => {
    const args = parseArgs(["gemini", "prompt", "--model"]);
    expect(() => strictStringOption(args, "model", "pro")).toThrow("--model requires a value");
  });

  test("rejects unknown options", () => {
    const args = parseArgs(["chatgpt", "list", "--unknown", "value"]);
    expect(() => validateOptions(args, ["limit", "json"])).toThrow("Unknown option(s): --unknown");
  });
});
