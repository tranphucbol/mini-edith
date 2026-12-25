# 014: ChatGPT Conversation Reads and Named Sessions

Status: Accepted

## Decision

### Conversation reads

Two `mini-edith chatgpt` commands send no prompt:

- `mini-edith chatgpt list [--limit <n>] [--offset <n>]` — recent conversations as `id`, `title`, `updated`,
  `archived`.
- `mini-edith chatgpt read <id> | mini-edith chatgpt read --session <name>` — the conversation's transcript, one entry
  per user and assistant turn, with citations resolved exactly as a live answer's are. Exactly one of the
  two forms, so a caller who bound a name never retypes a UUID.

Both are served by the daemon, because the client owns no browser. Both fetch from `/backend-api/` inside
the held page with the bearer token from `/api/auth/session`, which is the mechanism `archive()` already
uses at `src/browser/chatgpt.ts`. A read that authenticates with a token held in page
memory belongs in the page, as the write already there does (decision 011).

Parsing is pure and lives in `src/services/chatgpt/transcript.ts`, alongside `delta.ts` and
`citations.ts` and testable without Chromium:

- `readConversationList(raw: unknown): ChatGptConversationSummary[]`
- `readTranscript(raw: unknown): ChatGptTranscript`

`readTranscript` walks `current_node` up its `parent` links and reverses. It does not iterate `mapping`
in key order: `mapping` is a tree, and every edited prompt or regenerated answer leaves an abandoned
branch in it. Iterating the map returns those branches interleaved with the live one, producing a
transcript that reads as though the user asked the same question three times. This is the same class of
silent-corruption bug the sticky-`o`/`p` delta encoding produced, and it gets the same treatment: a
recorded fixture and a test that fails if the walk regresses to map order.

A node on that chain is a turn when all three hold — role, recipient, and content type are independent
filters, and the measurements below show each one is load-bearing:

- `message.author.role` is `user` or `assistant`
- `message.recipient` is `all`
- `message.content.content_type` is `text`

and then, for assistant nodes only, `metadata.is_thinking_preamble_message !== true`.

`resolveCitations` is reused unchanged on assistant turns, and `stripPillPrefix` is reused unchanged on
user turns.

### Named sessions

A prompt may name a session: `mini-edith chatgpt prompt "<text>" --session <name>`, defaulting to `default`.

A session is a remembered conversation id under a human name. The daemon keeps a map from session name to
the conversation that session last answered in; a prompt naming a session continues that conversation, and
a prompt naming a session that has none starts a new chat and binds it. `--continue` resolves per session
rather than against one global last conversation.

`mini-edith chatgpt sessions` lists them; `--session <name> --new` rebinds a name to a fresh thread.

The map persists to `<dataRoot>/chatgpt-sessions.json`, mode `0o600`, written after each turn. A name that
evaporates when the daemon restarts is not worth naming.

**Turns remain serialized.** All sessions share the one page: a prompt navigates that page to its
session's thread, sends, waits for the stream to finish, and only then may the next prompt navigate away.
`ChatGptDaemon` has a single queue. Sessions multiply the conversations mini-edith can
address; they do not multiply the turns it can run at once.

### Parallel turns are rejected

Not deferred — rejected, so the option is not re-proposed. Three routes exist and each is closed:

- **One tab, two threads.** A document navigation tears down the document and aborts its in-flight POST.
  Sending into thread A and navigating to thread B loses A's answer, and the `response.text()` capture
  never resolves.
- **Multiple tabs.** A background tab reports `document.hasFocus() === false` and
  `visibilityState: "hidden"`. That is exactly the pair `src/browser/chatgpt.ts` records minimizing
  was chosen to preserve, because the `openai-sentinel-proof-token` fingerprint embeds focus state.
  Parallel tabs discard the invariant the design was built on.
- **Concurrent `fetch` to `/backend-api/f/conversation` from one page.** Requires computing that sentinel
  proof token outside the app, which is the active evasion decision 011 refuses.

Separate minimized windows might survive the fingerprint, since the measured property was about a
minimized window rather than a foreground one. It is not pursued: it costs N Chromium windows, it multiplies
one account's concurrent authenticated streams, and 011 already records that OpenAI may rate-limit,
challenge, or suspend an account whose traffic looks automated. If a future need is strong enough to pay
that, this is the door.

### Details

- **Naming a session continues it.** `--session <name>` alone resolves against that name's binding; the
  first prompt under a name binds a fresh thread. Requiring `--session <name> --continue` for every turn
  after the first would make the name a label rather than a handle, which is the whole point of having one.
  With no flag at all a prompt opens a new thread. A bare `--continue` resolves against the named session's
  binding, and with no binding it fails naming both exits. The unnamed thread is itself a binding under the
  reserved name `default`, so it appears in `mini-edith chatgpt sessions` and a bare `--continue` survives a
  daemon restart: one storage rule covers every name.
- **A session name must match `^[a-z0-9][a-z0-9._-]{0,63}$`,** validated in `parseRequest` before the name
  reaches the store. `--session` takes a value, so it stays out of `src/cli/args.ts`'s `booleanOptions`;
  the residual trap is a forgotten name making the prompt text the name, and the pattern's rejection of
  spaces is what makes that loud. `--new` is a true boolean and joins that set.
- **Only bindings persist, not titles.** A title goes stale the moment ChatGPT retitles a thread, so
  `mini-edith chatgpt sessions` enriches each binding with the current title from one `listConversations` call
  and omits the column's value when that call fails. The file is `{ version: 1, sessions: { … } }`.
- **A corrupt sessions file is logged and treated as empty,** not fatal. Losing a binding costs one
  `--session <name> --new`; refusing to start costs the daemon.
- **`searched` is read from the user turn and carried onto that exchange's assistant turns.** `system_hints`
  is only on the user message, so reading it per node would report `searched: false` on every answer,
  including ones sitting beside resolved web citations.
- **The bearer-token dance is one private `apiFetch(action, path, init?)`** in `src/browser/chatgpt.ts`, and
  `archive`, `listConversations`, and `fetchConversation` are all one-line callers. `Content-Type` is set
  only when there is a body, so a read does not claim to send JSON.
- **A dead binding is a rebindable error.** `open()` failing on a binding-derived target is rewrapped to
  name the conversation and print the `--session <name> --new` that fixes it, rather than surfacing the raw
  navigation failure.

## Rationale

**Why reads.** `--continue=<id>` sends into an existing thread, but reads nothing back. Without `read`, an
agent asked to pick up a conversation started in the ChatGPT app would have to re-ask for a summary and trust the
model's recall of its own history. A transcript read is the difference between having the context and
asking the model to remember it.

**Why the page-fetch rather than the DOM.** The transcript view is virtualized, so a DOM scrape reads
whatever happens to be mounted, and it discards `content_references` entirely — the citation sentinels
never reach the DOM as data. The backend JSON carries the whole thread and the reference metadata in the
shape `citations.ts` already understands.

**Why names rather than raw ids.** A session adds no capability over `--continue=<id>`; it is a usable
handle. An agent juggling two threads must otherwise store two UUIDs and pass the right one
each time. With names it can interleave — prompt `research`, prompt `review`, prompt `research` again —
and each lands in its own thread without the caller tracking ids at all. That interleaving is what
"multiple sessions" is actually for, and it does not require concurrency.

**Why serial is enough.** Finish a turn, open the next thread, type the next prompt: that sequence in one tab
is all interleaving needs. Remembering which thread was which is bookkeeping, and it carries none of the
browser risk that concurrency does.

## Measured

Taken against a signed-in profile with the daemon stopped, per decision 007.

**Headless is refused on the user agent alone.** A headless launch reported
`navigator.webdriver: false` but `HeadlessChrome/152.0.0.0` in the user agent, and `chatgpt.com` answered
403 with the title `Just a moment...`. Relaunching the same profile with `--headed` returned 200 and the
title `ChatGPT`. This agrees with decision 011's measurement, and shows the user agent alone is sufficient to
trip Cloudflare.

**`GET /backend-api/conversations?offset=0&limit=3&order=updated`** → 200 with
`{ items: [{ id, title, create_time, update_time, is_archived, is_starred, is_temporary_chat, ... }] }`.
`mapping` and `current_node` are present but `null` in list form, so the list cannot substitute for the
detail fetch.

**`GET /backend-api/conversation/<id>`** → 200. Top level carries `title`, `create_time`, `update_time`,
`conversation_id`, `is_archived`, `default_model_slug`, `is_read_only`, `mapping`, `current_node`. Each
`mapping` node is `{ id, message, parent, children }` — a tree.

**The three filters are each load-bearing.** One sampled conversation held 80 nodes, whose
role/recipient/content-type census was:

| role/recipient/content_type     | count |
| ------------------------------- | ----- |
| `user/all/text`                 | 1     |
| `assistant/all/text`            | 4     |
| `assistant/web.run/code`        | 31    |
| `tool/all/text`                 | 28    |
| `assistant/all/thoughts`        | 12    |
| `assistant/all/reasoning_recap` | 1     |
| `assistant/container.exec/code` | 1     |
| `tool/all/execution_output`     | 1     |

`thoughts` and `reasoning_recap` are `assistant` with recipient `all`, so a role-and-recipient filter alone
admits the model's private reasoning into the transcript; only the content-type check excludes them.
Conversely `tool/all/text` is `text` with recipient `all`, so only the role check excludes tool output.

**Thinking preambles must be dropped explicitly.** Of the four `assistant/all/text` nodes, three carried
`metadata.is_thinking_preamble_message: true` with `end_turn: false` and lengths 185, 273, and 270; the
actual answer carried no preamble flag, `end_turn: true`, and length 6773. A transcript that keeps all
four reports four answers to one question. `selectAnswer`'s live-stream heuristic of picking the longest
candidate cannot be reused here, because a transcript has many turns and "longest overall" is meaningless
across them; the preamble flag is the principled discriminator.

**Citations are reusable unchanged.** The answer node carried `metadata.content_references` with eleven
`grouped_webpages` entries and one `sources_footnote`, and its text matched `/[\ue200-\ue206]/u` — the same
sentinel grammar `citations.ts` already parses. No separate transcript renderer is needed.

**The pill strip is reusable unchanged.** The stored user message carried
`metadata.serialization_metadata.custom_symbol_offsets` as
`[{ id: "search", symbol: "ecosystemMention", startIndex: 0, endIndex: 11 }]`, and its text began
`@Web search `. `stripPillPrefix` at `src/browser/chatgpt.ts` already reads `startIndex`/`endIndex`,
so it applies to stored messages verbatim.

Note the casing trap this exposes: `custom_symbol_offsets` uses camelCase `startIndex`/`endIndex`, while
`content_references` uses snake_case `start_idx`/`end_idx`. Both appear on the same message. Neither is a
typo, and normalizing one to match the other silently breaks it.

**The search hint is stored.** The stored user message also carries `metadata.system_hints`, so a transcript
can report which turns used web search without inferring it.

## Consequences

**`ChatGptSession` stays satisfiable by a fake.** `listConversations` and `fetchConversation` return parsed
JSON, which a test supplies from a fixture, so the daemon is tested with a plain object and no Chromium.

**A session can outlive its conversation.** The persisted map may name a thread the user has since deleted
in the ChatGPT app. Decision 012 measured that `/c/<deleted-id>` does not 404 — it renders, then redirects
to `/` after roughly four seconds of client-side fetch, which is why `open()` settles before asserting the
URL. A prompt into a dead session must surface that as a rebindable error rather than silently starting an
unrelated thread under the old name.

**A `--no-search` turn can still carry the search hint.** As decision 012 records, the search pill is not
page-local state and `ask()` only ever turns it on, so a `--no-search` turn following a searched one may still
carry the hint. Sessions make interleaved searched and unsearched prompts a normal pattern. Fixing it means
learning to turn the pill off, which is a separate change with its own selector risk.

**Reads do not queue behind prompts.** `list` and `read` need the page but not the composer, and putting
them through the prompt queue would make a transcript read wait behind a five-minute answer. They run
outside the queue. Both are `fetch` calls from page context and do not navigate, so they are safe to run
while a turn is streaming in the same page.

**Recorded fixtures are sanitized.** A list or conversation response must be scrubbed of account identifiers
before it lands in `test/fixtures/`: a detail response carries an `owner` field, and titles and prompt text
are user content.
