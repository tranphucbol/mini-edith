import { describe, expect, test } from "bun:test";
import type { LogRecord } from "@/core/debug.ts";
import { daemonLogger } from "@/services/chatgpt/log.ts";

const at = new Date("2026-11-11T08:17:41.696Z");

function harness(): { lines: string[]; forwarded: LogRecord[]; log: (record: LogRecord) => void } {
  const lines: string[] = [];
  const forwarded: LogRecord[] = [];
  const logger = daemonLogger(
    (line) => lines.push(line),
    { log: (record) => forwarded.push(record) },
    () => at,
  );
  return { lines, forwarded, log: (record) => logger.log(record) };
}

describe("ChatGPT daemon log", () => {
  test("writes a timestamped line for a warning, without --debug", () => {
    const { lines, log } = harness();
    log({
      level: "warn",
      message: "chatgpt.submit not accepted",
      fields: { attempt: 1, method: "send-button", evidence: "none" },
    });

    expect(lines).toEqual([
      "2026-11-11T08:17:41.696Z warn chatgpt.submit not accepted attempt=1 method=send-button evidence=none",
    ]);
  });

  test("writes info and errors, and leaves debug records and timings to --debug", () => {
    const { lines, forwarded, log } = harness();
    log({ level: "info", message: "chatgpt.submit accepted" });
    log({ level: "error", message: "chatgpt.submit refused" });
    log({ level: "debug", message: "chatgpt.detail" });
    log({ level: "info", message: "chatgpt.submit", durationMs: 812 });

    expect(lines).toEqual([
      "2026-11-11T08:17:41.696Z info chatgpt.submit accepted",
      "2026-11-11T08:17:41.696Z error chatgpt.submit refused",
    ]);
    // Every record still reaches the --debug logger, whatever this file keeps.
    expect(forwarded.map((record) => record.message)).toEqual([
      "chatgpt.submit accepted",
      "chatgpt.submit refused",
      "chatgpt.detail",
      "chatgpt.submit",
    ]);
  });
});
