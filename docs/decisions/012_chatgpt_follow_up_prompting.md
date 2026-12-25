# 012: ChatGPT Follow-Up Prompting

Status: Accepted

## Decision

`mini-edith chatgpt prompt "<text>" --continue` continues the conversation the session last answered in, and
`--continue=<id>` continues a named one. `PromptRequest` carries `follow?: true | string`; `PromptReply`
carries `continued: boolean`. `ChatGptSession.open(conversation?: string): Promise<void>` is one method that
navigates to a fresh thread when called with no argument and to `/c/<conversation>` when called with one.

What a bare `--continue` resolves against is the named session's binding, kept in
`<data root>/chatgpt-sessions.json`; see [decision 014](014_chatgpt_conversation_reads_and_named_sessions.md).

The browser proves the landing thread two ways: `open(id)` refuses to return until the page has actually
settled on `/c/<id>`, and `readRequest` reads `conversation_id` back out of the outgoing POST body as a
second, independent check inside `ask`. Either mismatch is a thrown error, never a silently-fresh answer.

## Rationale

Five questions about the web app decided the design, and each was measured against the live site: two prompts
established a conversation, a third continued it, a fourth re-invoked the search toggle on an
already-searching composer, and two navigations (real id, bogus id) were timed.

**1. Does a turn typed into `/c/<id>` post `conversation_id` and `parent_message_id`?** Yes, both. A turn
sent from `/` carries neither field. A turn sent after navigating to `/c/<id>` carries
`conversation_id: "<id>"` and `parent_message_id: "<the last message's id>"` in `messages[0]`'s sibling
fields. `readRequest` can therefore prove the landing thread by reading `body.conversation_id` and
asserting it equals the requested target, with no inference required.

**2. Is the Web search pill still active after navigating to `/c/<id>`, or does the load clear it?** It
survives, in every configuration tested: (a) navigating same-process from a fresh thread to `/c/<id>`
without re-invoking the tools menu — the next turn still carried `system_hints: ["search"]` and
`force_use_search: true`, and the prompt text still opened with the `@Web search` pill; (b) a completely
fresh browser process launched straight at `/c/<id>` with no prior turn in that process — same result.
The setting is not page-local React state (a full `page.goto` reload does not clear it), so it survives
`open(id)` regardless of what the previous process did.

Calling `enableWebSearch()` again when the pill is already active does not toggle it _off_: clicking
`Add files and more` → `Web search` on an already-searching composer is idempotent. `system_hints` stayed
`["search"]` and the prompt text carried exactly one `@Web search ` prefix, not a doubled or garbled one.
`ask()` therefore needs no special-casing for a follow-up turn: it calls `enableWebSearch()`
unconditionally when `options.search` is true.

**3. Does the follow-up SSE replay history, or carry only the new turn?** Only the new turn. Running
`applyStream`/`selectAnswer` from `src/services/chatgpt/delta.ts` against the captured follow-up
stream reconstructed exactly six envelopes — a `web.run` tool call, two `tool`/`all` results, and three
`assistant`/`all` envelopes, of which exactly one carried non-empty text. No echo of the earlier user turn or
earlier answer appeared in the stream at all, so `selectAnswer`'s longest-candidate rule picks the correct
message. The answer correctly named the prior question, which is only possible if the backend attached this
turn to the existing thread.

**4. What does `/c/<bogus-id>` do?** It silently redirects to `/`, and it does so slowly enough to defeat a
naive check. Timed against a real conversation id and a syntactically-valid but nonexistent one:

|          | right after `domcontentloaded`                    | after `networkidle` (~4.5s later) |
| -------- | ------------------------------------------------- | --------------------------------- |
| real id  | `/c/<real-id>`                                    | `/c/<real-id>` (unchanged)        |
| bogus id | `/c/<bogus-id>` (**unchanged — no redirect yet**) | `/`                               |

The bogus id's URL still shows `/c/<bogus-id>` immediately after `domcontentloaded`; the app fetches the
conversation client-side, finds nothing, and only then redirects — a client-side round trip that took
about four seconds in this measurement. A composer is present and `isVisible()` returns true on the
redirected home page in both cases, so the composer's presence proves nothing: it renders on `/` regardless
of whether the intended conversation ever loaded. **The guard must wait for the navigation to settle
(`page.waitForLoadState('networkidle')` or equivalent) before reading `page.url()`; checking immediately after
`goto` resolves would pass a bogus id.**

**5. What is `page.url()` after `goto('/c/<id>')`?** Exactly `https://chatgpt.com/c/<id>` for a real id,
both immediately and after settling — no trailing slash, no query string, no case change. A substring/exact
match against `/c/<id>` is sound, provided it is read only after the settle wait from measurement 4.

## Consequences

`open(conversation?)` calls `goto` on the target, then `waitForLoadState('networkidle', { timeout:
composerTimeoutMs }).catch(() => undefined)` (swallowed, matching how `setWindowState` treats a
best-effort wait — a network that never idles should not turn a real success into a timeout failure), then
asserts `page.url()` contains `/c/<conversation>` before returning. This runs _before_ `typePrompt` is
reachable from `ask`, so a deleted, foreign, or malformed id never sends a keystroke.

The mismatch assert in `ask()` compares the requested `conversation` (when the caller passed one) against
the outgoing body's `conversation_id`, as defence in depth behind the URL guard — the URL guard catches a
dead id before anything is typed, and the body assert catches the class of failure where the composer landed
correctly but ChatGPT's own routing attached the sent message elsewhere.

`ask()` requires no branch for follow-up vs. fresh, because the search toggle was measured idempotent.

Because the search setting is sticky rather than page-local, a `--no-search` turn immediately following a
searched one — follow-up or not — may still carry the search hint: `ask()` only ever turns the pill _on_ and
never off.
