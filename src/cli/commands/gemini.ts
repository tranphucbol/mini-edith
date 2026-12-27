import { GeminiBrowser, unusualTrafficMessage } from "@/browser/gemini.ts";
import type { Config } from "@/core/config.ts";
import { requireConfirmation } from "@/core/errors.ts";
import {
  chromiumBrowserNames,
  chromiumImportSupported,
  geminiImportTarget,
  listChromiumProfiles,
  readImportableCookies,
  resolveChromiumProfile,
  sessionCookieNames,
  unsupportedPlatformMessage,
} from "@/core/session/chromium-profile.ts";
import type { DaemonState } from "@/services/chatgpt/launcher.ts";
import { formatSources } from "@/services/gemini/citations.ts";
import { assistantJobCalls } from "@/services/assistant/client.ts";
import { JobStore } from "@/services/assistant/jobs.ts";
import { settledReply } from "@/services/assistant/wait.ts";
import { callGemini, geminiLogName, submitGeminiJob, waitForGeminiJob } from "@/services/gemini/client.ts";
import { GeminiDaemon } from "@/services/gemini/daemon.ts";
import {
  geminiProtocolVersion,
  parseConversationId,
  parseGeminiModel,
  parseSessionName,
  type PromptReply,
  type PromptRequest,
  type StoredPromptRequest,
} from "@/services/gemini/protocol.ts";
import { GeminiSessionStore } from "@/services/gemini/sessions.ts";
import { formatGeminiTranscript } from "@/services/gemini/transcript.ts";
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
 * Gemini is reached by driving its web app in a held, headed browser, like ChatGPT: a daemon owns the
 * session and the other commands are thin clients of its socket. See docs/decisions/019_gemini_prompting.md.
 */

const maxTimeoutSeconds = 3_600;
const defaultTimeoutSeconds = 300;
const maxListLimit = 100;
const defaultListLimit = 20;

const version = geminiProtocolVersion;

export { mimeTypeFor, readAttachments } from "@/cli/assistant-commands.ts";

const probe = (config: Config): Promise<DaemonState | undefined> => probeAssistant(gemini, config);

const auth: CommandDefinition = {
  usage: "mini-edith gemini auth [--refresh]",
  authentication: true,
  output: false,
  async execute({ config, writeLine, logger }, args) {
    validateOptions(args, ["refresh"]);
    if (args.positionals.length > 0) throw new Error("Gemini auth accepts no arguments");
    const refresh = booleanFlag(args, "refresh", "Gemini auth");
    if (await probe(config)) {
      throw new Error(
        "mini-edith gemini serve is running and holds the profile. Stop it first: mini-edith gemini stop",
      );
    }
    const outcome = await new GeminiBrowser(config, logger).authenticate({
      refresh,
      onWindow: () =>
        writeLine("Sign in to Google in the window that opens; it closes by itself once you are signed in."),
    });
    writeLine(outcome === "already-signed-in" ? "Gemini is already signed in." : "Gemini is signed in.");
    writeLine("Start the session with: mini-edith gemini serve");
    return handled;
  },
};

const prompt: CommandDefinition = {
  usage: [
    'mini-edith gemini prompt "<text>" [--model <name>] [--file <path>]... [--search]',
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
    const background = asyncFlag(args, "Gemini prompt");
    const session = sessionOption(args, parseSessionName);
    const text = args.positionals.join(" ").trim();
    if (!text) throw new Error("Gemini prompt requires the prompt text");
    const modelValue = args.options.model;
    if (modelValue === true) throw new Error("--model requires a value");
    const model = parseGeminiModel(modelValue);
    const search = booleanFlag(args, "search", "Gemini prompt");
    const follow = followOption(args, parseConversationId);
    const fresh = booleanFlag(args, "new", "Gemini prompt");
    if (fresh && follow !== undefined) throw new Error("--new and --continue cannot be combined");
    const timeoutMs = integerOption(args, "timeout", defaultTimeoutSeconds, maxTimeoutSeconds) * 1_000;
    const files = await readAttachments(cwd, repeatedOption(args, "file"));

    const client = { socketPath: config.geminiSocket };
    const submitted = await submitGeminiJob(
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
    if (background) return submittedOutcome("gemini", args, submitted);
    try {
      const job = await waitForGeminiJob(submitted.id, {
        client,
        timeoutMs: timeoutMs + blockingWaitGraceMs,
      });
      return promptOutcome(args, job.id, settledReply("gemini", job));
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
      label: answer.label ?? "",
      modelName: answer.modelName ?? "",
      conversation: answer.conversation,
      continued: answer.continued,
      session: answer.session,
      files: answer.files,
      elapsedMs: answer.elapsedMs,
    });
  }
  const sources = formatSources(answer.sources);
  return output(sources ? `${answer.answer}\n\n${sources}` : answer.answer);
}

const gemini: HeldAssistant<PromptRequest, StoredPromptRequest, PromptReply> = {
  area: "gemini",
  version,
  socket: (config) => config.geminiSocket,
  profile: (config) => config.geminiProfile,
  logName: geminiLogName,
  challenged: unusualTrafficMessage,
  jobs: assistantJobCalls("gemini", version),
  outcome: promptOutcome,
  open: (config, logger) => {
    const browser = new GeminiBrowser(config, logger);
    const daemon = new GeminiDaemon({
      socketPath: config.geminiSocket,
      session: browser,
      sessions: new GeminiSessionStore({ path: config.geminiSessions, logger }),
      jobs: new JobStore({ directory: config.geminiJobs, area: "gemini", logger }),
      logger,
    });
    return { browser, daemon };
  },
};

const { serve, job, jobs, cancel, status, stop } = daemonCommands(gemini);

const models: CommandDefinition = {
  usage: "mini-edith gemini models",
  defaultColumns: ["model", "label", "available", "selected"],
  async execute({ config }, args) {
    validateOptions(args, ["json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Gemini models accepts no arguments");
    const reply = await callGemini({ kind: "models", version }, "models", { socketPath: config.geminiSocket });
    return output(reply.models.map((entry) => ({ ...entry })));
  },
};

const list: CommandDefinition = {
  usage: "mini-edith gemini list [--limit 20]",
  defaultColumns: ["id", "title", "updated"],
  async execute({ config }, args) {
    validateOptions(args, ["limit", "json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Gemini list accepts no arguments");
    const limit = integerOption(args, "limit", defaultListLimit, maxListLimit);
    const reply = await callGemini({ kind: "list", version, limit }, "list", { socketPath: config.geminiSocket });
    return output(
      reply.conversations.map((conversation) => ({ ...conversation, updated: conversation.updated ?? "" })),
    );
  },
};

const read: CommandDefinition = {
  usage: "mini-edith gemini read <conversation-id> | mini-edith gemini read --session <name>",
  async execute({ config }, args) {
    validateOptions(args, ["session", "json", "columns"]);
    const session = sessionOption(args, parseSessionName);
    const [positional, ...extra] = args.positionals;
    if (extra.length > 0) throw new Error("Gemini read accepts one conversation id");
    if (positional !== undefined && session !== undefined) {
      throw new Error("Gemini read takes either a conversation id or --session <name>, not both");
    }
    const conversation =
      positional !== undefined
        ? parseConversationId(positional)
        : await resolveSessionConversation(config.geminiSocket, session);
    const reply = await callGemini({ kind: "read", version, conversation }, "read", {
      socketPath: config.geminiSocket,
    });
    if (args.output === "json") {
      return output({ conversation: reply.conversation, title: reply.title ?? "", turns: reply.turns });
    }
    return output(formatGeminiTranscript(reply));
  },
};

async function resolveSessionConversation(socketPath: string, session: string | undefined): Promise<string> {
  if (session === undefined) throw new Error("Gemini read requires a conversation id or --session <name>");
  const reply = await callGemini({ kind: "sessions", version }, "sessions", { socketPath });
  const binding = reply.sessions.find((candidate) => candidate.session === session);
  if (!binding) throw new Error(`No Gemini session named "${session}". List them with: mini-edith gemini sessions`);
  return binding.conversation;
}

const sessions: CommandDefinition = {
  usage: "mini-edith gemini sessions",
  defaultColumns: ["session", "conversation", "title"],
  async execute({ config }, args) {
    validateOptions(args, ["json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Gemini sessions accepts no arguments");
    const reply = await callGemini({ kind: "sessions", version }, "sessions", { socketPath: config.geminiSocket });
    return output(reply.sessions.map((binding) => ({ ...binding, title: binding.title ?? "" })));
  },
};

const profiles: CommandDefinition = {
  usage: `mini-edith gemini profiles [--from <${chromiumBrowserNames.join("|")}>] [--dir <user-data-dir>]`,
  defaultColumns: ["browser", "profile", "directory", "session"],
  async execute(_context, args) {
    validateOptions(args, ["from", "dir", "json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Gemini profiles accepts no arguments");
    if (!chromiumImportSupported()) throw new Error(unsupportedPlatformMessage(geminiImportTarget));
    const listings = await listChromiumProfiles(
      {
        browser: strictStringOption(args, "from", "") || undefined,
        directory: strictStringOption(args, "dir", "") || undefined,
      },
      geminiImportTarget,
    );
    return output(
      listings.map((listing) => ({
        browser: listing.browser,
        profile: listing.profile,
        directory: listing.directory,
        session: listing.session,
      })),
    );
  },
};

const importSession: CommandDefinition = {
  usage: [
    `mini-edith gemini import-session --from <${chromiumBrowserNames.join("|")}> [--profile <name>]`,
    "        [--dir <user-data-dir>] --confirm",
  ],
  async execute({ config, writeLine, logger }, args) {
    validateOptions(args, ["from", "profile", "dir", "confirm", "json", "columns"]);
    if (args.positionals.length > 0) throw new Error("Gemini import-session accepts no arguments");
    const from = requiredOption(args, "from");
    const profileName = strictStringOption(args, "profile", "") || undefined;
    const directory = strictStringOption(args, "dir", "") || undefined;
    if (!chromiumImportSupported()) throw new Error(unsupportedPlatformMessage(geminiImportTarget));
    requireConfirmation(
      args.options.confirm,
      "Gemini import-session reads the source browser's Keychain item and copies its whole Google account session; " +
        "it requires explicit --confirm",
      "gemini",
    );
    if (await probe(config)) {
      throw new Error(
        "mini-edith gemini serve is running and holds the profile. Stop it first: mini-edith gemini stop",
      );
    }
    const source = await resolveChromiumProfile({ browser: from, profileName, directory });
    const cookies = await readImportableCookies(source, geminiImportTarget);
    if (sessionCookieNames(geminiImportTarget, cookies).length === 0) {
      throw new Error(
        `${source.label} profile "${source.profileName}" carries no Google session. ` +
          `Sign in to Google in ${source.label} first, then rerun this command.`,
      );
    }
    const { sessionCookies } = await new GeminiBrowser(config, logger).importSession(cookies);
    const result = {
      browser: source.label,
      profile: source.profileName,
      directory: source.profileDirectory,
      imported: cookies.length,
      sessionCookies,
    };
    if (args.output === "json") return output(result);
    writeLine(`Imported ${cookies.length} cookies from ${source.label} profile "${source.profileName}".`);
    writeLine(`Session cookies now in the Gemini profile: ${sessionCookies.join(", ")}`);
    writeLine(
      `Google revokes a session that two browsers keep using: do not use Google in that ${source.label} profile ` +
        "again, or both copies are signed out (signing out there ends it here too). " +
        "mini-edith gemini auth signs the Gemini profile in on its own instead.",
    );
    writeLine("Start the session with: mini-edith gemini serve");
    return handled;
  },
};

export const geminiTool: ToolDefinition = {
  area: "gemini",
  title: "Gemini",
  summary: "Prompt Gemini with files and model choice, require Search grounding, and continue conversations",
  commands: {
    auth,
    serve,
    prompt,
    job,
    jobs,
    cancel,
    models,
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
      throw new Error(`Unknown Gemini command: ${args.command || "(missing)"}`);
    },
  },
};
