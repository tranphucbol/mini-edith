# 015: ChatGPT Image Generation

Status: Accepted

## Decision

One command generates an image:

```
mini-edith chatgpt image "<prompt>" --out <file> [--session <name>] [--continue[=<id>]] [--archive]
                               [--force] [--timeout 300]
```

`--out` is required. The image is written to that path by the CLI, and refused if the path exists unless
`--force` is given. The daemon returns bytes, the adapter writes them, and no image data is ever printed to a
terminal. `--json` reports the path, byte count, mime type, dimensions, and conversation id — never the
bytes.

### An image turn is a second browser method, not a flag on `ask`

`ChatGptBrowser.askForImage(prompt, options)` is separate from `ask()`, because the two have different
completion contracts and sharing one would mean `ask()`'s callers inherit a poll loop they do not need.

`ask()` treats `await response.text()` on the `POST /backend-api/f/conversation` body as "the answer is
in hand." For text that is true. For an image it is not: the measurements below show that stream closing
after 3.4 seconds carrying **no image at all**, with the file arriving roughly 34 seconds later through a
channel the stream does not describe. `ask()`'s contract is not merely incomplete for images, it is
structurally wrong for them, and a `mode: "image"` flag would leave a method whose return value means one
thing on one branch and another on the other.

So `askForImage` is two phases:

1. **Send.** Open the tools menu, click **Create image**, type the prompt, submit, and capture the POST
   exactly as `ask()` does. Assert `system_hints` contains `picture_v2`. Keep the conversation id. Discard
   nothing else: the stream is retained for phase 2's failure path.
2. **Collect.** Poll `GET /backend-api/conversations/<id>/files?limit=200` from page context with the
   bearer token from `/api/auth/session` — the mechanism `archive()` uses at `src/browser/chatgpt.ts`
   and decision 014 reuses for reads. Accept the first item satisfying
   `library_file_category === "image" && state === "ready"` whose `file_id` was not present before the send.
   Then `GET /backend-api/files/<file_id>/download` for a signed same-origin `download_url`, fetch it, and
   return the bytes.

Bytes cross from page context to Node as base64, because `page.evaluate` returns JSON.

### The pre-send baseline is load-bearing

The set of `file_id`s already in the conversation is captured **before** submitting, and the poll accepts
only an id absent from it.

Without that baseline a `--continue` into a conversation that already holds an image returns that old image
instantly, reporting success for a prompt the model has not finished answering. The failure is silent and
plausible — a real PNG, from the right conversation, matching nothing the caller asked for. Correlating on
`origination_message_id` instead is not available: the image turn's stream carries a `tool` message with
`parts: []`, so there is no assistant message id to correlate against at the moment the poll starts.

### Timeout without an image is a failure that must explain itself

A refusal is not distinguishable from slowness at the network layer: both are a `/files` endpoint that
never yields a new image. When the budget expires, `askForImage` applies `applyStream` to the retained
stream and runs `selectAnswer`. If an assistant text message is present, its text becomes the error
message, because that text is the refusal. If none is present, the error names the elapsed time, the
conversation id, and the `/c/<id>` URL so a human can look.

### The pill prefix needs a literal strip

`stripPillPrefix` at `src/browser/chatgpt.ts` is driven by offsets, and the Create image pill
serializes `custom_symbol_offsets` as `null` — measured, and unlike the Web search pill, which supplies
proper offsets. The recorded prompt therefore arrives as `@Create image <prompt>`, and a strip
driven by offsets alone returns it unchanged.

`stripPillPrefix` therefore has a literal-prefix fallback applied only when offsets are absent and the image hint
is present, matching a leading `@Create image ` and nothing else. It is deliberately not a general
`/^@[A-Z][a-z ]+ /` rule: a prompt that legitimately begins `@Create image` is indistinguishable from a pill under
that rule, whereas an exact known-pill match is a bounded claim. `promptLoss` then applies unchanged, which
matters: without the strip, the extra 14 characters could stand in for lost ones when the prompt is compared with
what was sent.

### Serialization and protocol

The image turn goes through `ChatGptDaemon`'s single queue. It drives the composer in the one
page, so it must. A prompt queued behind an image waits the full generation, measured at 39 seconds; the
`list` and `read` reads that decision 014 puts outside the queue are unaffected.

## Measured

Driven headed through Playwright on a signed-in profile. `test/fixtures/chatgpt-image.sse` is a sanitized copy
of one stream.

**The menu item exists and is reachable.** The composer button is `data-testid="composer-plus-btn"` with
`aria-label="Add files and more"`, and the panel lists, in order: Add photos & files, Add from library,
**Create image**, Web search, Deep research, Visualize, and any connected apps. No element in that panel
carries `role="menuitem"`, `role="menuitemradio"`, or `role="option"` —
`document.querySelectorAll("[role='menuitem'],[role='menuitemradio'],[role='option']")` returned `[]`. A
`getByRole("menuitem", ...)` candidate therefore cannot match on that build. `Create image` is selected by
text, with no role candidate offered.

**The label is not unique to the menu.** Measured on the second image in one thread: a conversation turn that
used a tool renders that tool's pill as its own element whose text is exactly `Create image`, and it sits
ahead of the menu entry in document order. A page-wide `getByText("Create image", { exact: true }).first()`
therefore clicks a paragraph in the transcript, the menu never opens (`composer-plus-btn` stayed
`aria-expanded="false"`), the prompt goes out with no `picture_v2`, and the turn fails much later with the
model answering in plain text. With the menu open the probe found two matches:
`-,-,-,-,main,conversation-turn-3` and `-,-,-,-,main,-`. Conversation turns are the only part of the page
carrying `data-testid="conversation-turn-*"`, so `clickToolMenuItem` picks the first match that is _not_
inside one, polling 25 × 200 ms so that a menu still painting is not mistaken for a menu without the entry.
Three consecutive runs on one thread selected index 0, 1, then 2 as the transcript grew. `enableWebSearch`
shares the helper for the same reason.

**The menu entry is chosen as a button, not only as a non-transcript node.** Measured Nov 26 2026, the page
carried no `data-testid="conversation-turn-*"` at all. A turn was `[data-turn-key]`, and its copy of the label
was a pill span (`data-prompt-link-href="chatgpt-system-hint://picture_v2"`) inside a paragraph, which
excluding the other marker alone does not catch. The menu entry was a `button[data-list-navigation-item]`
inside the composer's floating overlay. `clickToolMenuItem` requires a `button` ancestor and excludes
`conversation-turn-*`, `[data-turn-key]`, links, and `nav`.

**The request hint is `picture_v2`.** `POST /backend-api/f/conversation` carried
`system_hints: ["picture_v2"]` at both `messages[0].metadata.system_hints` and the top level, with
`model: "gpt-5-6-thinking"`, `thinking_effort: "extended"`, and
`model_response_contracts: [{ id: "photo_upload_action.v1", ... }]`. `messages[0].content` was
`{ content_type: "text", parts: ["@Create image a small red origami crane on a plain white background"] }`
and `custom_symbol_offsets` was `null`.

**The stream never carries the image.** Two runs: 3585 bytes in 3422 ms, and 3567 bytes. Both ended
`message_stream_complete`, `conversation_detail_metadata`, `data: [DONE]`. The only message was `author.role:
"tool"` with content `{ content_type: "multimodal_text", parts: [] }` — parts empty. The metadata says why:
`server_ste_metadata.turn_use_case: "image gen"`, `resume_with_websockets: true`, a `permissions` entry `{
type: "notification", notification_channel_id: "image_gen", notification_channel_name: "ImageGen" }`, an
`async_source`, and a `resume_conversation_token` frame. A screenshot 15 seconds after `[DONE]` still read
"Generating a more detailed image — hang tight" over a placeholder. Across 72 captured `/backend-api/`
requests in that window, none fetched an image asset; delivery is over a websocket, and Playwright's `request`
event does not report websocket frames.

**The library endpoint yields the file, and the download is a two-hop.**
`GET /backend-api/conversations/<id>/files?limit=200` returned items shaped:

```json
{
  "file_id": "file_00000000000000000000000000000001",
  "file_name": "Red Origami Crane in White Space.png",
  "mime_type": "image/png",
  "file_extension": "png",
  "file_size_bytes": 930570,
  "library_file_category": "image",
  "library_artifact_type": "image",
  "content_backing_kind": "sediment",
  "state": "ready",
  "origination_message_id": "00000000-…",
  "origination_thread_id": "00000000-…",
  "expires_at": null
}
```

`GET /backend-api/files/<file_id>/download` then returned `status: "success"` and a `download_url` on
`https://chatgpt.com/backend-api/estuary/content?...&sig=<64 hex>` — same origin, signed, with
`file_size_bytes` repeated. Fetching it returned 200, `content-type: image/png`, **930570 bytes**, magic
`89 50 4e 47 0d 0a 1a 0a`. The byte count matched `file_size_bytes` exactly, so the reported size is a usable
integrity check.

**The poll predicate is "absent, then ready."** At stream-done + 1119 ms, `/files` returned `items: []`. At
stream-done + 34355 ms the item appeared **already `state: "ready"`**. Across eleven polls at two-second
intervals no intermediate state was ever observed — the item does not exist until it is ready, so there is
no `processing` state to wait through and no partial file to guard against. Total wall time from submit to
ready: **38963 ms**. A second image in the same conversation arrived as a second item, 997280 bytes,
`"Blue Origami Boat on White.png"`, which is the observation the pre-send baseline defends against.

**The conversation detail is a viable but worse second path.**
`GET /backend-api/conversation/<id>` carries parts with `content_type: "image_asset_pointer"`,
`asset_pointer: "sediment://file_0000…"`, plus `size_bytes: 930570`, `width: 1254`, `height: 1254`,
`metadata.dalle.gen_id`, and `metadata.generation.{gen_id,gen_size:"smimage",orientation:"square"}`. It is
rejected as the poll target for two reasons: two distinct mapping nodes carried the **identical**
`asset_pointer`, so it requires dedupe the `/files` list does not; and it exposes no `state`, so "present"
and "ready" cannot be distinguished. It is retained only as the source of `width` and `height`, which
`/files` does not report, fetched once after the image is in hand.

## Rationale

**Why a separate command rather than `prompt --image`.** `prompt` returns text on stdout and takes no
`--out`. An image-producing `prompt` would make `--out` conditionally required, make the answer field
conditionally empty, and make the exit-time file write conditional — three branches inside one command to
avoid one new adapter. `src/cli/commands/` is where per-command parsing belongs, and a command is the
cheapest unit in this codebase: one adapter file section and one entry in a `commands` map.

**Why poll rather than listen.** The delivery channel is a websocket, and `resume_with_websockets: true`
plus the resume token say the app resumes a stream through it. mini-edith could open that websocket, but it
would have to reproduce the resume handshake — which means reconstructing an authenticated protocol outside
the app, the same class of work decision 011 refuses for the sentinel proof token. Polling a documented
REST endpoint the page itself calls costs one request every two seconds for under a minute and reproduces
nothing.

**Why base64 over the socket rather than a daemon-side write.** The daemon runs detached, spawned by
`startBackgroundDaemon` with `stdio` pointed at a log file, and its working directory is not the caller's.
A relative `--out` resolved daemon-side would land somewhere the user did not name. The CLI has the user's cwd.

**Why `--out` is required rather than defaulted.** A defaulted filename would come from `file_name`, which
is model-generated prose — `"Red Origami Crane in White Space.png"`. Writing model output to a
model-chosen path in the user's cwd is a filename-safety problem mini-edith would then have to solve, so the
caller names the file.

## Consequences

**A ~1.3 MB frame crosses the socket.** 930570 bytes base64-encode to about 1240760, and `decodeFrames`
accumulates a frame as a single string before parsing. That is fine at this size and on a Unix socket, but
it makes frame size a function of image size, and the client's read buffer grows to hold
the whole thing. A hard cap on accepted `file_size_bytes` belongs in the daemon so a pathological file
cannot be turned into unbounded memory in two processes.

**One image blocks the queue for about 40 seconds.** That is a longer typical block than a text turn. Decision
014's out-of-queue reads mean a transcript read still answers during a generation.

**`stripPillPrefix` has two modes.** Offsets when present, one literal prefix when not. The literal
list is a maintenance surface: a renamed pill silently stops being stripped, and the symptom is a prompt
echo with `@Create image ` on the front rather than an error. A test pins the exact string, and the
`system_hints` assertion still fails loudly if the tool itself stops being selected, so the pill rename
cannot mask a missing tool.

**Multiple images per turn are reported, not written.** If the poll finds more than one new ready image,
the first is returned and the reply reports how many others existed with their file ids. Writing all of
them would require `--out` to become a directory or a template, and fetching one by id later would require
another command. Both are deliberate non-goals here.

**The account-level risk of decision 011 is unchanged in kind and larger in degree.** Image generation is
metered separately from text on consumer plans, and a command that spends 40 seconds of GPU per invocation
is more conspicuous than one that streams text. 011's mitigation stands: opt-in daemon, confined profile,
never auto-triggered. The OpenAI Images API remains the supported route for anything programmatic, and this
command exists for the same reason the prompt command does: a ChatGPT subscription includes no API access.

**Selector risk concentrates on one string.** `Create image` is matched by visible text with no role
fallback, because no role exists to fall back to. A UI relabel breaks it with an error naming the label
and where it was looked for, which is also how `enableWebSearch` fails and is acceptable —
but it is a one-string dependency on a surface OpenAI changes often. The dependency is two-part: the
label, and the menu entry being a `button` while the transcript copy is not. The turn marker alone is
fragile: `data-testid="conversation-turn-*"` disappeared in Nov 2026. If the menu ever stops
using buttons, the entry is reported missing with an error naming the label.

**The client's reply budget is per request kind, and the kinds are enumerated twice.** `replyBudgetMs`
gives a turn its own timeout plus grace and everything else ten seconds. A turn kind missing from that
branch would fail at ten seconds while the daemon is still working, which fixture tests cannot see because
they never cross the socket with a slow reply, so the predicate is a named `isTurn` with a unit test per kind.
