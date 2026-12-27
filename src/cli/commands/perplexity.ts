import { PerplexityBrowser, perplexityChallengeMessage } from "@/browser/perplexity.ts";
import type { Config } from "@/core/config.ts";
import { requireConfirmation } from "@/core/errors.ts";
import {
  chromiumBrowserNames,
  chromiumImportSupported,
  listChromiumProfiles,
  perplexityImportTarget,
  readImportableCookies,
  resolveChromiumProfile,
  unsupportedPlatformMessage,
} from "@/core/session/chromium-profile.ts";
import { parseNamedSession } from "@/services/assistant/frames.ts";
import { JobStore } from "@/services/assistant/jobs.ts";
import type { PromptRequest, StoredPromptRequest } from "@/services/assistant/requests.ts";
import { NamedSessionStore } from "@/services/assistant/session-store.ts";
import { formatSources } from "@/services/assistant/sources.ts";
import { formatTranscript } from "@/services/assistant/transcript.ts";
import { settledReply } from "@/services/assistant/wait.ts";
import { callPerplexity, perplexityJobs, perplexityLogName } from "@/services/perplexity/client.ts";
import { PerplexityDaemon } from "@/services/perplexity/daemon.ts";
import {
  parseConversationId,
  parsePerplexityModel,
  perplexityProtocolVersion as version,
  type PromptReply,
} from "@/services/perplexity/protocol.ts";
import {
  integerOption,
  repeatedOption,
  requiredOption,
  strictStringOption,
  validateOptions,
  type ParsedArgs,
} from "@/cli/args.ts";
import {
  booleanFlag,
  daemonCommands,
  followOption,
  probeAssistant,
  readAttachments,
  sessionOption,
  type HeldAssistant,
} from "@/cli/assistant-commands.ts";
import { asyncFlag, blockingWaitGraceMs, submittedOutcome, waitTimedOut } from "@/cli/jobs.ts";
import { handled, output, type CommandDefinition, type CommandOutcome, type ToolDefinition } from "@/cli/types.ts";

/**
 * Perplexity is reached by driving its web app in a held browser, headless by default, and shares
 * Gemini's daemon commands. See docs/decisions/027_perplexity_prompting.md.
 */

const maxTimeoutSeconds = 3_600;
const defaultTimeoutSeconds = 300;
const maxListLimit = 100;
const defaultListLimit = 20;

const parseSession = (value: unknown): string => parseNamedSession(value, "Perplexity");

async function requireFreeProfile(config: Config): Promise<void> {
  if (await probeAssistant(perplexity, config)) {
    throw new Error(
      "mini-edith perplexity serve is running and holds the profile. Stop it first: mini-edith perplexity stop",
    );
  }
}

const auth: CommandDefinition = {
  usage: "mini-edith perplexity auth [--refresh]",
  authentication: true,
  output: false,
  async execute({ config, writeLine, logger }, args) {
    validateOptions(args, ["refresh"]);
    if (args.positionals.length > 0) throw new Error("Perplexity auth accepts no arguments");
    const refresh = args.options.refresh;
    if (refresh !== undefined && refresh !== true) throw new Error("Perplexity auth --refresh accepts no value");
    await requireFreeProfile(config);
    const outcome = await new PerplexityBrowser(config, logger).authenticate({
      refresh: refresh === true,
      onWindow: () =>
        writeLine(
          "Sign in to Perplexity in the window that opens. It closes by itself once you are signed in; " +
            "if it stays open, quit it with Cmd+Q.",
        ),
    });
    writeLine(outcome === "already-signed-in" ? "Perplexity is already signed in." : "Perplexity is signed in.");
    writeLine("Start the session with: mini-edith perplexity serve");
    return handled;
  },
};

const profiles: CommandDefinition = {
  usage: `mini-edith perplexity profiles [--from <${chromiumBrowserNames.join("|")}>] [--dir <user-data-dir>]`,
  defaultColumns: ["browser", "profile", "directory", "session"],
  async execute(_context, args) {
    validateOptions(args, ["from", "dir", "json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Perplexity profiles accepts no arguments");
    if (!chromiumImportSupported()) throw new Error(unsupportedPlatformMessage(perplexityImportTarget));
    const listings = await listChromiumProfiles(
      {
        browser: strictStringOption(args, "from", "") || undefined,
        directory: strictStringOption(args, "dir", "") || undefined,
      },
      perplexityImportTarget,
    );
    return output(
      listings.map(({ browser, profile, directory, session }) => ({ browser, profile, directory, session })),
    );
  },
};

const importSession: CommandDefinition = {
  usage: [
    `mini-edith perplexity import-session --from <${chromiumBrowserNames.join("|")}> [--profile <name>]`,
    "        [--dir <user-data-dir>] --confirm",
  ],
  async execute({ config, writeLine, logger }, args) {
    validateOptions(args, ["from", "profile", "dir", "confirm", "json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Perplexity import-session accepts no arguments");
    const from = requiredOption(args, "from");
    const profileName = strictStringOption(args, "profile", "") || undefined;
    const directory = strictStringOption(args, "dir", "") || undefined;
    if (!chromiumImportSupported()) throw new Error(unsupportedPlatformMessage(perplexityImportTarget));
    requireConfirmation(
      args.options.confirm,
      "Perplexity import-session reads the source browser's Keychain item and requires explicit --confirm",
      "perplexity",
    );
    await requireFreeProfile(config);
    const source = await resolveChromiumProfile({ browser: from, profileName, directory });
    const cookies = await readImportableCookies(source, perplexityImportTarget);
    const { sessionCookies } = await new PerplexityBrowser(config, logger).importSession(cookies);
    const result = {
      browser: source.label,
      profile: source.profileName,
      directory: source.profileDirectory,
      imported: cookies.length,
      sessionCookies,
    };
    if (args.output === "json") return output(result);
    writeLine(`Imported ${cookies.length} Perplexity cookies from ${source.label} profile "${source.profileName}".`);
    writeLine(`This is the same session, not a copy: signing out in ${source.label} may end it here too.`);
    writeLine("Verify with: mini-edith perplexity auth");
    return handled;
  },
};

const prompt: CommandDefinition = {
  usage: [
    'mini-edith perplexity prompt "<text>" [--model <name>] [--file <path>]... [--search]',
    "        [--continue[=<id>]] [--session <name>] [--new] [--timeout 300] [--async]",
  ],
  async execute(context, args) {
    const { config, cwd } = context;
    validateOptions(args, [
      "model",
      "file",
      "search",
      "continue",
      "session",
      "new",
      "timeout",
      "async",
      "json",
      "columns",
    ]);
    const background = asyncFlag(args, "Perplexity prompt");
    const session = sessionOption(args, parseSession);
    const text = args.positionals.join(" ").trim();
    if (!text) throw new Error("Perplexity prompt requires the prompt text");
    if (args.options.model === true) throw new Error("--model requires a value");
    const model = parsePerplexityModel(args.options.model);
    const search = booleanFlag(args, "search", "Perplexity prompt");
    const follow = followOption(args, parseConversationId);
    const fresh = booleanFlag(args, "new", "Perplexity prompt");
    if (fresh && follow !== undefined) throw new Error("--new and --continue cannot be combined");
    const timeoutMs = integerOption(args, "timeout", defaultTimeoutSeconds, maxTimeoutSeconds) * 1_000;
    const files = await readAttachments(cwd, repeatedOption(args, "file"));

    const client = { socketPath: config.perplexitySocket };
    const submitted = await perplexityJobs.submit(
      {
        kind: "prompt",
        version,
        prompt: text,
        ...(model === undefined ? {} : { model }),
        files,
        search,
        ...(follow === undefined ? {} : { follow }),
        ...(session === undefined ? {} : { session }),
        ...(fresh ? { fresh: true as const } : {}),
        timeoutMs,
      },
      client,
    );
    if (background) return submittedOutcome("perplexity", args, submitted);
    try {
      const job = await perplexityJobs.wait(submitted.id, {
        client,
        timeoutMs: timeoutMs + blockingWaitGraceMs,
      });
      return promptOutcome(args, job.id, settledReply("perplexity", job));
    } catch (error) {
      return waitTimedOut(context, error);
    }
  },
};

function promptOutcome(args: ParsedArgs, job: string, answer: PromptReply): CommandOutcome {
  if (args.output === "json") {
    return output({
      job,
      prompt: answer.prompt,
      response: answer.answer,
      sources: answer.sources,
      model: answer.model,
      label: answer.label,
      mode: answer.mode,
      conversation: answer.conversation,
      continued: answer.continued,
      session: answer.session,
      files: answer.files,
      elapsedMs: answer.elapsedMs,
    });
  }
  // Sources are the reason to ask Perplexity, so an answer without any says so.
  return output(`${answer.answer}\n\n${formatSources(answer.sources) || "Sources: none"}`);
}

const perplexity: HeldAssistant<PromptRequest, StoredPromptRequest, PromptReply> = {
  area: "perplexity",
  version,
  socket: (config) => config.perplexitySocket,
  profile: (config) => config.perplexityProfile,
  logName: perplexityLogName,
  challenged: perplexityChallengeMessage,
  reportsHeadless: true,
  jobs: perplexityJobs,
  outcome: promptOutcome,
  open: (config, logger) => {
    const browser = new PerplexityBrowser(config, logger);
    const daemon = new PerplexityDaemon({
      socketPath: config.perplexitySocket,
      session: browser,
      sessions: new NamedSessionStore({ path: config.perplexitySessions, area: "perplexity", logger }),
      jobs: new JobStore({ directory: config.perplexityJobs, area: "perplexity", logger }),
      logger,
    });
    return { browser, daemon };
  },
};

const { serve, job, jobs, cancel, status, stop } = daemonCommands(perplexity);

const models: CommandDefinition = {
  usage: "mini-edith perplexity models",
  defaultColumns: ["model", "label", "plan", "available"],
  async execute({ config }, args) {
    validateOptions(args, ["json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Perplexity models accepts no arguments");
    const reply = await callPerplexity({ kind: "models", version }, "models", { socketPath: config.perplexitySocket });
    return output(reply.models.map((entry) => ({ ...entry })));
  },
};

const usage: CommandDefinition = {
  usage: "mini-edith perplexity usage",
  defaultColumns: ["kind", "available", "remaining", "plan"],
  async execute({ config }, args) {
    validateOptions(args, ["json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Perplexity usage accepts no arguments");
    const reply = await callPerplexity({ kind: "usage", version }, "usage", { socketPath: config.perplexitySocket });
    return output(reply.usage.map((entry) => ({ ...entry, remaining: entry.remaining ?? "", plan: reply.plan })));
  },
};

const list: CommandDefinition = {
  usage: "mini-edith perplexity list [--limit 20]",
  defaultColumns: ["id", "title", "updated"],
  async execute({ config, writeError }, args) {
    validateOptions(args, ["limit", "json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Perplexity list accepts no arguments");
    const limit = integerOption(args, "limit", defaultListLimit, maxListLimit);
    const reply = await callPerplexity({ kind: "list", version, limit }, "list", {
      socketPath: config.perplexitySocket,
    });
    if (reply.truncated) {
      writeError("mini-edith stopped reading before the end of the list, so older conversations may be missing.");
    }
    return output(reply.conversations.map((entry) => ({ ...entry, updated: entry.updated ?? "" })));
  },
};

const read: CommandDefinition = {
  usage: "mini-edith perplexity read <conversation-id> | mini-edith perplexity read --session <name>",
  async execute({ config }, args) {
    validateOptions(args, ["session", "json", "columns"]);
    const session = sessionOption(args, parseSession);
    const [positional, ...extra] = args.positionals;
    if (extra.length > 0) throw new Error("Perplexity read accepts one conversation id");
    if (positional !== undefined && session !== undefined) {
      throw new Error("Perplexity read takes either a conversation id or --session <name>, not both");
    }
    const conversation =
      positional === undefined
        ? await sessionConversation(config.perplexitySocket, session)
        : parseConversationId(positional);
    const reply = await callPerplexity({ kind: "read", version, conversation }, "read", {
      socketPath: config.perplexitySocket,
    });
    if (args.output === "json") {
      return output({ conversation: reply.conversation, title: reply.title ?? "", turns: reply.turns });
    }
    return output(formatTranscript("perplexity", reply));
  },
};

async function sessionConversation(socketPath: string, session: string | undefined): Promise<string> {
  if (session === undefined) throw new Error("Perplexity read requires a conversation id or --session <name>");
  const reply = await callPerplexity({ kind: "sessions", version }, "sessions", { socketPath });
  const binding = reply.sessions.find((candidate) => candidate.session === session);
  if (!binding)
    throw new Error(`No Perplexity session named "${session}". List them with: mini-edith perplexity sessions`);
  return binding.conversation;
}

const sessions: CommandDefinition = {
  usage: "mini-edith perplexity sessions",
  defaultColumns: ["session", "conversation", "title"],
  async execute({ config }, args) {
    validateOptions(args, ["json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Perplexity sessions accepts no arguments");
    const reply = await callPerplexity({ kind: "sessions", version }, "sessions", {
      socketPath: config.perplexitySocket,
    });
    return output(reply.sessions.map((binding) => ({ ...binding, title: binding.title ?? "" })));
  },
};

export const perplexityTool: ToolDefinition = {
  area: "perplexity",
  title: "Perplexity",
  summary: "Prompt Perplexity and get its answer with numbered sources, and continue conversations",
  commands: {
    auth,
    serve,
    prompt,
    job,
    jobs,
    cancel,
    models,
    usage,
    list,
    read,
    sessions,
    status,
    stop,
    profiles,
    "import-session": importSession,
  },
  unknownCommand: {
    usage: [],
    async execute(_context, args) {
      throw new Error(`Unknown Perplexity command: ${args.command || "(missing)"}`);
    },
  },
};
