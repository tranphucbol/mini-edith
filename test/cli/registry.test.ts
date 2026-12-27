import { describe, expect, test } from "bun:test";
import { toolRegistry } from "@/cli/registry.ts";

describe("output command registry metadata", () => {
  test("preserves every output-producing command and its default columns", () => {
    // `output: false` is what help reads to decide whether to advertise --json and --columns, so this
    // list and the scoped help pages cannot drift apart; see docs/decisions/006_scoped_help.md.
    const outputCommands = Object.fromEntries(
      toolRegistry.flatMap((tool) =>
        Object.entries(tool.commands)
          .filter(([, command]) => command.output !== false)
          .map(([name, command]) => [`${tool.area} ${name}`, command.defaultColumns]),
      ),
    );

    expect(outputCommands).toEqual({
      "chatgpt prompt": undefined,
      "chatgpt image": undefined,
      "chatgpt job": undefined,
      "chatgpt jobs": ["id", "kind", "session", "state", "submitted", "elapsed"],
      "chatgpt cancel": undefined,
      "chatgpt list": ["id", "title", "updated", "archived"],
      "chatgpt read": undefined,
      "chatgpt sessions": ["session", "conversation", "title"],
      "chatgpt status": [
        "running",
        "browserOpen",
        "signedIn",
        "challenged",
        "busy",
        "queued",
        "job",
        "pid",
        "uptimeSeconds",
      ],
      "chatgpt profiles": ["browser", "profile", "directory", "session"],
      "chatgpt import-session": undefined,
      "gemini prompt": undefined,
      "gemini job": undefined,
      "gemini jobs": ["id", "kind", "session", "state", "submitted", "elapsed"],
      "gemini cancel": undefined,
      "gemini models": ["model", "label", "available", "selected"],
      "gemini list": ["id", "title", "updated"],
      "gemini read": undefined,
      "gemini sessions": ["session", "conversation", "title"],
      "gemini status": [
        "running",
        "browserOpen",
        "signedIn",
        "challenged",
        "busy",
        "queued",
        "job",
        "pid",
        "uptimeSeconds",
      ],
      "gemini profiles": ["browser", "profile", "directory", "session"],
      "gemini import-session": undefined,
      "perplexity prompt": undefined,
      "perplexity job": undefined,
      "perplexity jobs": ["id", "kind", "session", "state", "submitted", "elapsed"],
      "perplexity cancel": undefined,
      "perplexity models": ["model", "label", "plan", "available"],
      "perplexity usage": ["kind", "available", "remaining", "plan"],
      "perplexity list": ["id", "title", "updated"],
      "perplexity read": undefined,
      "perplexity sessions": ["session", "conversation", "title"],
      "perplexity status": [
        "running",
        "browserOpen",
        "headless",
        "signedIn",
        "challenged",
        "busy",
        "queued",
        "job",
        "pid",
        "uptimeSeconds",
      ],
      "perplexity profiles": ["browser", "profile", "directory", "session"],
      "perplexity import-session": undefined,
    });
  });
});
