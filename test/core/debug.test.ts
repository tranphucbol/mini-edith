import { describe, expect, test } from "bun:test";
import {
  allowsLevel,
  debugLocation,
  debugModeMessage,
  DebugTimer,
  failureReason,
  logLevelMessage,
  maxFieldLength,
  parseDebugMode,
  parseLogLevel,
  renderRecord,
  standardErrorSink,
  unknownLocation,
  type DebugSink,
  type LogRecord,
} from "@/core/debug.ts";

function recordingSink(records: LogRecord[]): DebugSink {
  return { write: (record) => records.push(record), finish: () => undefined };
}

describe("parseDebugMode", () => {
  test("reads a bare --debug as direct and each named mode as itself", () => {
    expect(parseDebugMode(true, "--debug")).toBe("direct");
    expect(parseDebugMode(undefined, "--debug")).toBeUndefined();
    for (const mode of ["none", "direct", "file", "both"] as const) {
      expect(parseDebugMode(mode, "--debug")).toBe(mode);
    }
  });

  test("rejects the removed booleans, naming the replacement for each", () => {
    expect(() => parseDebugMode("true", "--debug")).toThrow(
      '--debug must be one of "none", "direct", "file", "both" (was true — use "direct")',
    );
    expect(() => parseDebugMode("false", "--debug")).toThrow('(was false — use "none")');
    expect(() => parseDebugMode("verbose", "--debug")).toThrow(
      '--debug must be one of "none", "direct", "file", "both"',
    );
    expect(debugModeMessage('"debug"', "verbose")).toBe('"debug" must be one of "none", "direct", "file", "both"');
  });
});

describe("parseLogLevel", () => {
  test("reads each level and rejects everything else, including a bare flag", () => {
    for (const level of ["error", "warn", "info", "debug", "trace"] as const) {
      expect(parseLogLevel(level, "--debug-level")).toBe(level);
    }
    expect(parseLogLevel(undefined, "--debug-level")).toBeUndefined();
    expect(() => parseLogLevel(true, "--debug-level")).toThrow(logLevelMessage("--debug-level"));
    expect(() => parseLogLevel("chatty", "--debug-level")).toThrow(
      '--debug-level must be one of "error", "warn", "info", "debug", "trace"',
    );
  });
});

describe("allowsLevel", () => {
  test("admits a record at or below the configured level", () => {
    expect(allowsLevel("debug", "debug")).toBe(true);
    expect(allowsLevel("debug", "warn")).toBe(true);
    expect(allowsLevel("debug", "trace")).toBe(false);
    expect(allowsLevel("trace", "trace")).toBe(true);
    expect(allowsLevel("warn", "debug")).toBe(false);
    expect(allowsLevel("warn", "error")).toBe(true);
  });
});

describe("renderRecord", () => {
  test("renders a timing at the default level without naming the level", () => {
    expect(renderRecord({ level: "debug", message: "config.load", durationMs: 4.24 })).toBe("config.load: 4.2 ms");
  });

  test("names a level other than debug, so a warning is legible among timings", () => {
    expect(renderRecord({ level: "warn", message: "gemini.auth.missing" })).toBe("warn gemini.auth.missing");
  });

  test("renders fields as key=value after the message", () => {
    expect(
      renderRecord({ level: "trace", message: "gemini.request", fields: { method: "GET", attempt: 2, warm: true } }),
    ).toBe("trace gemini.request method=GET attempt=2 warm=true");
  });

  // The structural half of the secrecy guard: a query or fragment cannot survive being passed.
  test("reduces any url-named field to its origin and path", () => {
    const record: LogRecord = {
      level: "trace",
      message: "browser.navigate",
      fields: {
        url: "https://login.example.test/authorize?login_hint=secret#access_token=secret",
        redirectUrl: "https://app.example.test/oauth/callback?code=secret-code",
      },
    };
    const rendered = renderRecord(record);
    expect(rendered).toBe(
      "trace browser.navigate url=https://login.example.test/authorize redirectUrl=https://app.example.test/oauth/callback",
    );
    expect(rendered).not.toContain("secret");
  });

  test("flattens and truncates a field value, so no record can carry a payload", () => {
    const rendered = renderRecord({
      level: "trace",
      message: "gemini.response",
      fields: { note: `line\none\t${"x".repeat(200)}` },
    });
    expect(rendered).not.toContain("\n");
    expect(rendered.endsWith("...")).toBe(true);
    expect(rendered.length).toBeLessThan(maxFieldLength + 40);
  });

  test("records a failure's first line with every URL reduced to origin and path", () => {
    const error = new Error(
      "Request to https://gemini.example.test/api/query?token=secret#frag failed\nstack detail with secret",
    );
    expect(failureReason(error)).toBe("Request to https://gemini.example.test/api/query failed");
    expect(failureReason("plain")).toBe("plain");
  });
});

describe("DebugTimer", () => {
  test("fans one record out to every sink, filtered once by level", () => {
    const first: LogRecord[] = [];
    const second: LogRecord[] = [];
    const timer = new DebugTimer([recordingSink(first), recordingSink(second)], () => 0, 0, "debug");

    timer.log({ level: "trace", message: "suppressed" });
    timer.log({ level: "warn", message: "surfaced" });
    timer.log({ level: "debug", message: "timed", durationMs: 1 });

    expect(first.map((record) => record.message)).toEqual(["surfaced", "timed"]);
    expect(second).toEqual(first);
  });

  test("suppresses the total when the level is below debug, and still ends the run", () => {
    const ends: Array<{ outcome: string; timed: boolean }> = [];
    const timer = new DebugTimer(
      [{ write: () => undefined, finish: (outcome, _totalMs, timed) => ends.push({ outcome, timed }) }],
      () => 0,
      0,
      "warn",
    );

    timer.finish("failed");

    expect(ends).toEqual([{ outcome: "failed", timed: false }]);
  });

  test("prints a completed action and the total to standard error unchanged", async () => {
    const errors: string[] = [];
    const times = [0, 10, 40];
    const timer = new DebugTimer([standardErrorSink((line) => errors.push(line))], () => times.shift() as number, 0);

    await timer.measure("fixture.lookup", async () => undefined);
    timer.finish();

    expect(errors).toEqual(["[debug] fixture.lookup: 10.0 ms", "[debug] total: 40.0 ms"]);
  });
});

describe("debugLocation", () => {
  test("keeps the origin and the path", () => {
    expect(debugLocation("https://app.example.test/account/login")).toBe("https://app.example.test/account/login");
  });

  test("drops the query and the fragment that carry a sign-in credential", () => {
    expect(debugLocation("https://login.example.test/authorize?login_hint=secret-hint&state=secret-state")).toBe(
      "https://login.example.test/authorize",
    );
    expect(debugLocation("https://app.example.test/oauth/callback?code=secret-code")).toBe(
      "https://app.example.test/oauth/callback",
    );
    expect(debugLocation("https://login.example.test/authorize#access_token=secret-token")).toBe(
      "https://login.example.test/authorize",
    );
  });

  test("names a non-HTTP location by its scheme alone", () => {
    expect(debugLocation("about:blank")).toBe("about:");
  });

  test("reports an unparseable location as unknown", () => {
    expect(debugLocation("not a url")).toBe(unknownLocation);
  });
});
