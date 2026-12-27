import { describe, expect, test } from "bun:test";
import type { Config } from "@/core/config.ts";
import { parseArgs } from "@/cli/args.ts";
import { daemonCommands, type HeldAssistant } from "@/cli/assistant-commands.ts";
import type { ToolContext } from "@/cli/types.ts";

/** A foreground serve over a fake browser and daemon; `events` is the order in which they were used. */
function serve(started: boolean) {
  const events: string[] = [];
  let end = (): void => undefined;
  const ended = new Promise<void>((resolve) => (end = resolve));
  const assistant = {
    area: "perplexity",
    socket: () => "/tmp/x.sock",
    open: () => ({
      browser: {
        start: async () => void events.push("start"),
        started: async () => started,
        signedIn: async () => true,
        onWindowLost: () => undefined,
        close: async () => void events.push("browser closed"),
      },
      daemon: {
        listen: async () => void events.push("listen"),
        stopped: () => ended,
        stop: () => {
          events.push("stop");
          end();
        },
        close: async () => void events.push("daemon closed"),
      },
    }),
  } as unknown as HeldAssistant<never, never, never>;
  const context = { config: {} as Config, writeLine: () => undefined } as unknown as ToolContext;
  const done = daemonCommands(assistant).serve.execute(context, parseArgs(["perplexity", "serve", "--foreground"]));
  return { events, done };
}

describe("a foreground assistant daemon", () => {
  test.each(["SIGTERM", "SIGINT"] as const)("closes the browser and stops listening on %s", async (signal) => {
    const before = process.listenerCount(signal);
    const { events, done } = serve(true);
    await Bun.sleep(5);
    expect(events).toEqual(["start", "listen"]);
    for (const listener of process.listeners(signal).slice(before)) listener(signal);
    await done;
    expect(events).toEqual(["start", "listen", "stop", "daemon closed", "browser closed"]);
    expect(process.listenerCount(signal)).toBe(before);
  });

  test("ends when the browser was lost during its start", async () => {
    const { events, done } = serve(false);
    await done;
    expect(events).toContain("browser closed");
  });
});
