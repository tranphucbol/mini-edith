# 011: ChatGPT Prompting Through A Held Browser Session

Status: Accepted

## Decision

The `chatgpt` area asks ChatGPT a question with web search forced on and returns the answer with
its citations resolved, by driving the signed-in `chatgpt.com` web UI in a **headed** Chromium held open by
a long-running local daemon:

```sh
mini-edith chatgpt serve [--foreground]
mini-edith chatgpt prompt <text> [--no-search] [--archive] [--timeout <s>] [--json]
mini-edith chatgpt status
mini-edith chatgpt stop
```

`serve` **detaches into the background by default**: it spawns itself with `--foreground`, waits for the
child to answer on the socket, prints where the session and its log live, and exits. `--foreground` runs
the daemon in the invoking terminal instead, which is what the child uses and what makes the session
debuggable with `--debug`. Either way the daemon owns the browser for its whole lifetime and listens on a
Unix domain socket at `<dataRoot>/chatgpt.sock` with mode `0600`; the child's own output goes to
`<dataRoot>/chatgpt.log`. `prompt` is a thin client that connects to that socket, sends one
newline-delimited JSON request, and prints the result; it never launches Chromium, never opens the profile,
and fails with an instruction to run `serve` when the socket is absent or refused.

The browser uses a persistent profile of its own, `<dataRoot>/chatgpt-browser`, with its own
`${profile}.lock`. It is always launched headed, because headless is refused by the origin, but the window is
**minimized** through CDP `Browser.setWindowBounds` immediately after the page is created and before the first
navigation, so a background session never takes the user's focus. A visible window appears only when the
profile carries no account session: `serve` then relaunches restored for sign-in and relaunches minimized once
the session cookie appears.

Minimizing is not the obvious choice and two simpler ones were measured and rejected first.
`--window-position=-32000,-32000` is silently overridden, because Chrome restores window placement from the
persistent profile's saved session; the window opened at `0,25` with the flag set. Moving it afterwards with
CDP does not work either, because macOS clamps negative bounds back toward the screen: a requested `-32000`
became `-1242`, leaving a visible sliver. Minimizing is honoured, confirmed through Chrome's own AppleScript
dictionary reporting `miniaturized: true`, and it is safe for the sentinel fingerprint: a minimized window
still reports `document.hasFocus()` true and completes a full forced-search turn, which matters because the
`openai-sentinel-proof-token` embeds the document's focus state.

`serve` doubles as the sign-in surface: it reads the profile's cookie jar for the account session and, when
it is missing, shows a window and waits for the user to sign in manually before reporting ready. The
composer is deliberately not the test — ChatGPT renders one to logged-out visitors, so a DOM probe reports
a ready session on an anonymous profile and every prompt then hangs until its timeout. The token is stored
chunked as `__Secure-next-auth.session-token.0`/`.1` because it exceeds the 4 KB cookie limit, so the check
matches on that prefix rather than an exact name.

Web search is forced by clicking the tools menu (`Add files and more` → `Web search`), which serializes
into the outgoing request as `messages[0].metadata.system_hints == ["search"]`. The daemon asserts that
field on every send and fails loudly when it is missing, rather than returning an uncited answer.
`--no-search` skips the menu interaction and drops the assertion.

Answers are rendered with numbered markers spliced in place of the private-use-area citation sentinels,
followed by a `Sources:` block. `--json` returns the full structured result regardless.

Each prompt opens a new conversation. `--archive` archives it afterwards; archiving is opt-in, and a
failure to archive is logged and never fails the command. `--continue` and `--continue=<id>` append to an
existing conversation instead; see decision 012.

## Rationale

**There is no HTTP path to this origin, so the browser is not an implementation detail.** A client that
replays the profile's cookies over plain HTTP is refused. The `POST /backend-api/f/conversation` that carries
a prompt requires `openai-sentinel-proof-token` alongside a Turnstile token, and that proof token base64-decodes to a
fingerprint array over signals only a live, rendered, focused page possesses — the page's React internal
container key (`__reactContainer$…`), the stringification of `navigator.mimeTypes`, the document
focus state, and sub-millisecond performance timings. A `x-conduit-token` with a **60-second TTL** pins the
request to one backend pod and is reissued per response. Reproducing that outside a real page is not a
porting exercise; it is reimplementing an anti-automation system that is redesigned specifically to be
unreproducible. Driving the page is the only honest option, which is why this area owns a browser instead
of a transport.

**Headless is refused by the origin, headed is not, and minimizing is how a headed session stays out of
the way.** The same persistent profile, same Chromium, same cookies, differing only in launch mode:

| Launch mode                                                                     | Cloudflare                 |
| ------------------------------------------------------------------------------- | -------------------------- |
| Playwright `headless: true`                                                     | **403** `Just a moment...` |
| Chrome `--headless=new`                                                         | **403**                    |
| `--headless=new` + spoofed UA + `--disable-blink-features=AutomationControlled` | 200                        |
| Headed, minimized through CDP                                                   | 200                        |

The 403 survived 32 seconds and two reloads, so it is not a transient challenge, and it happens on a fully
authenticated profile — the session token, `cf_clearance`, and `_puid` were all present while it was being
refused. What the origin objects to is the automation surface: the headless UA reports `HeadlessChrome` and
`navigator.webdriver` is `true`. Spoofing the UA and disabling the automation flag does clear Cloudflare
and does complete a real turn, and it is **deliberately not** what this area does. That path only works by
actively misrepresenting the client, it breaks whenever detection is retuned, and the account carrying the
risk is the user's. A minimized headed window reaches the same result by hiding a genuine browser rather than
disguising it.

**The daemon is a latency and stability choice, not a correctness one, and the record should say so.** What
defeats bot detection is the profile on disk, not the process staying alive: the sentinel bootstrap
(`conversation/prepare` → `sentinel/chat-requirements/prepare` → `sentinel/ping` →
`chat-requirements/finalize` → `sentinel/req`) re-runs on every turn regardless of how long the page has
been open, so a per-prompt headed launch would work. A held session avoids paying Chromium startup and
that bootstrap per prompt, and avoids repeatedly flashing a window onto the user's screen. It costs a
process to supervise and a socket to manage. Both shapes are viable; the held session was chosen.

**The daemon owns all the logic because the alternative leaks the session.** The other way to let a
short-lived `prompt` reach a held browser is to have the daemon expose CDP and let the client attach. Chromium
exposes CDP only over a localhost TCP port, and any local process that can reach that port can read the
cookies and the bearer token. That is incompatible with a tool that creates its data directories `0700`. A
Unix socket at `0600` is enforced by filesystem permissions, and keeping composer driving, response capture,
and delta parsing inside the daemon means the client needs no Playwright and no profile access at all.

**Forcing search needed measurement, because the obvious field is the wrong one.** An early probe produced
a cited answer merely because the prompt text contained the word "websearch", which is incidental model
behaviour and not a switch. The actual switch is **message-level**: with the tools-menu pill applied, the
request carried `messages[0].metadata.system_hints == ["search"]` while the top-level `system_hints`
stayed `[]`. Writing to the top-level field — the one a reader would reach for first — would silently do
nothing. The pill also serializes into the prompt as the literal prefix `@Web search `, with
`custom_symbol_offsets` marking characters 0–11 as an `ecosystemMention` symbol rather than user text, so
echoing the prompt back requires stripping that range. The assertion on the outgoing body exists because
this whole mechanism is a UI affordance: when OpenAI changes the menu, the failure mode without an
assertion is a confident uncited answer, which is worse than an error.

The tools menu is used rather than the visible `Search the web` chip because the chips are onboarding
suggestions, each paired with a `Dismiss` button, and vanish permanently once dismissed. The menu item is
durable.

**Response capture works with Playwright's own API.** `context.on('response')` filtered to the send, then
`await response.text()`, returned the complete `text/event-stream` body — **51,751 bytes across 94 lines,
resolving in 7,724 ms** — with `content_references` and `safe_urls` both present, and exactly one send per
prompt. No `addInitScript` `fetch` wrapper or CDP interception is needed. `response.text()` blocking until
the stream completes is acceptable because a prompt has no incremental consumer.

**The delta protocol has one property that makes a plausible parser silently wrong.** Under
`delta_encoding "v1"`, the `o` (operation) and `p` (pointer) fields are **sticky**: a frame carrying only
`v` inherits them from the last frame that named them. An applier that requires `o` on each frame
finds 4 of roughly 19 operations and reassembles this from a question about Deno's latest release:

> "The current **stable Deno it as the **Latest** release."

Fluent, well-formed, and missing half the answer, with nothing raised. With stickiness handled the same
stream yields 364 coherent characters. Every other invariant in this area is a correctness detail; this one
is the difference between an answer and a convincing fabrication, so it is pinned by its own test against
a recorded fixture.

Three further properties of the stream were measured and each removes an option:

- `append` is polymorphic on the target's runtime type — string concatenation on
  `/message/content/parts/0`, array extension on `/safe_urls`, and object key-merge on a
  `content_references` entry, which is how `items[]` and `status` arrive. A string-concatenating applier
  corrupts the tree.
- Frames carrying a `type` field are side-channel envelopes, not tree mutations
  (`resume_conversation_token`, `input_message`, `title_generation`, `message_marker`, `url_moderation`,
  `server_ste_metadata`, `message_stream_complete`, `conversation_detail_metadata`), and the stream
  terminates with `data: [DONE]`. Applying them as patches is meaningless.
- Reading only the final tree state removes a lifecycle problem rather than solving it. References arrive
  provisional — `type: "hidden"`, `invalid: true`, `safe_urls: []` — and are corrected by later operations.
  A mid-stream reader must reconcile that; a final-state reader observes all three references already
  `invalid: false`. The defensive filter is retained only for streams that end early.

**Citations are three kinds, not one, and the difference is visible in the data.** The sentinel grammar is
`\ue200<kind>\ue202<field>[\ue202<field>…]\ue201`, and that same answer produced one of each:

| `type`             | `items[]` | Rendering                                     |
| ------------------ | --------- | --------------------------------------------- |
| `grouped_webpages` | populated | numbered `[n]` marker plus a `Sources:` entry |
| `url`              | empty     | inline link; the fields are title then URL    |
| `sources_footnote` | empty     | stripped                                      |

Numbering only what carries `items[]` is what keeps a marker meaningful: a `url` reference has no title,
attribution, or publication date to put in a sources list, so numbering it would produce an entry that
says nothing. `start_idx`/`end_idx` exactly span the sentinel and index into the assembled text, so
splices are applied in descending `start_idx` order. **`end_idx` can exceed the text length** — the
footnote reference spanned `364..365` against 364 characters — so splicing clamps, because the
alternative is a throw or a corrupted tail on a perfectly ordinary answer.

Numbered markers with a trailing sources list were chosen over stripping citations or appending a bare URL
list because the binding between a specific claim and its source is the only reason to force search in the
first place. A trailing list of five URLs against four paragraphs tells the reader nothing about which
sentence rests on which page.

## Consequences

`src/browser/chatgpt.ts` owns the browser and launches Chromium headed unconditionally. Its profile
lock treats an owner as stale only when its process is dead, never by age, because a held daemon legitimately
keeps the lock for days.

`src/services/chatgpt/` holds the delta applier, the citation renderer, the socket protocol, the daemon,
and the client. The split is deliberate: the applier and renderer are pure functions over recorded SSE
text, so the two highest-risk behaviours in the area are tested without a browser, against a
recorded, sanitized fixture.

`mini-edith chatgpt serve --foreground` does not terminate by itself: it blocks inside `execute` and exits on
signal, which releases the lock and unlinks the socket through the ordinary path. `prompt`, `status`, and
`stop` open no browser and take no lock.

`Config` carries `chatgptProfile`, derived from `dataRoot`.

The area is inherently brittle, and this is the accepted cost rather than an oversight. Four things are pinned
to a UI that OpenAI changes without notice: the `Add files and more` button name, the `Web search` menu item,
the composer's accessible name, and the shape of the delta stream. Two of them fail loudly — a missing button
raises, and a missing `search` hint trips the assertion. The others are covered by fixture tests that detect a
protocol change only after someone records a new fixture. When it was measured, the menu item did not match
`getByRole('menuitem', { name: /Web search/ })` and had to be reached by text, which is a fair preview of how
stable these selectors are.

Automating the ChatGPT web interface is at odds with OpenAI's terms for programmatic access, which direct
automated use to the API. This area exists because a ChatGPT subscription includes web search but no API
access to the same capability, and the risk it accepts is account-level: OpenAI may
rate-limit, challenge, or suspend an account it detects driving the UI. That is a real and unmitigated
consequence of adopting this decision, and it is the reason the area is opt-in, runs under an explicitly
started daemon, and is confined to its own profile rather than being wired into anything that runs
automatically.

Prompts and answers are conversation content stored in the user's ChatGPT history. `--archive` reduces
clutter but is not deletion, and nothing here makes a prompt private. The debug channel records only the
resolved command name, so prompt text does not reach `debug.log` through decision 009's existing rule.

The daemon serialises turns, because one page cannot interleave two sends. Concurrent `prompt`
invocations queue rather than fail, and a prompt behind a long-running one waits for it. Model and
thinking-effort selection are out of scope: the session inherits whatever the profile's UI defaults are,
and `gpt-5-6-thinking` at extended effort took 7.7 s on a short factual question and 28.6 s on a longer
one, so the default `--timeout` is generous rather than tight.
