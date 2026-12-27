# ChatGPT

Start the held browser session once, then prompt it from any terminal:

```sh
mini-edith chatgpt serve
mini-edith chatgpt status
mini-edith chatgpt prompt "who is the current CEO of Microsoft"
mini-edith chatgpt prompt "what is the latest stable Bun version" --archive --json
mini-edith chatgpt prompt "explain a monad in one sentence" --no-search
mini-edith chatgpt prompt "and what changed in that release" --continue
mini-edith chatgpt prompt "summarise that in one line" --continue=<conversation id from --json>
mini-edith chatgpt prompt "name three Go web frameworks" --session alpha
mini-edith chatgpt prompt "which of those is fastest" --session alpha
mini-edith chatgpt prompt "start over on this topic" --session alpha --new
mini-edith chatgpt prompt "summarise this lecture and list its main points" --file transcript.txt --no-search
mini-edith chatgpt prompt "compare these two" --file before.csv --file after.csv
mini-edith chatgpt image "a red origami crane on a plain white background" --out crane.png
mini-edith chatgpt image "make the background navy" --out crane-navy.png --continue
mini-edith chatgpt image "a flat vector logo of a paper boat" --out boat.png --session art --archive
mini-edith chatgpt sessions
mini-edith chatgpt list --limit 5
mini-edith chatgpt read <conversation id>
mini-edith chatgpt read --session alpha
mini-edith chatgpt read https://chatgpt.com/c/<conversation id> --images ./answer-images
mini-edith chatgpt prompt "compare Cursor and Claude Code plan mode, with screenshots" --images ./shots
mini-edith chatgpt profiles
mini-edith chatgpt import-session --from brave --profile Personal --restart --confirm
mini-edith chatgpt stop
```

`serve` starts a detached daemon and returns after the daemon's Unix socket answers. Running it again is safe
and reports that the session already exists. The child owns a separate persistent profile at `<data
root>/chatgpt-browser`; it launches a real headed Chromium-family browser because ChatGPT rejects ordinary
headless Chromium, minimizes the window before navigation, and restores it only when a human must sign in. Use
`serve --foreground` only to keep the daemon attached for `--debug`; background output goes to `<data
root>/chatgpt.log`.

Closing the browser window stops the session, the same as `mini-edith chatgpt stop`. `status` reports whether the
daemon is running, whether it still holds a browser window (`browserOpen`), whether it is signed in, and
whether it is processing a prompt. A running daemon with `browserOpen=false` cannot answer a prompt and
cannot be fixed by signing in; restart it with `mini-edith chatgpt stop && mini-edith chatgpt serve`.

When sign-in cannot complete in mini-edith's own window — Google refuses OAuth in a browser it identifies as
automated, which is what mini-edith's profile is — sign in to ChatGPT in your everyday browser instead and import
that session with `mini-edith chatgpt import-session`.

`mini-edith chatgpt profiles` shows what there is to import from, one row per profile, with `session` marking the
ones that are signed in to ChatGPT:

```
BROWSER  PROFILE   DIRECTORY  SESSION
-------  --------  ---------  -------
brave    Personal  Default    true
brave    Work      Profile 1  false
chrome   Home      Default    true
```

It surveys every installed browser by default; `--from` narrows it to one and `--dir` points at a
non-standard user-data directory. It needs no confirmation because it reads cookie names and hosts only and
decrypts nothing, so it opens no Keychain item.

The `BROWSER` and `PROFILE` columns are exactly what the import takes. `--from` names the browser (`brave`,
`chrome`, `edge`, or `chromium`) and selects the macOS Keychain item that decrypts its cookies; `--profile`
names the profile as that browser's own switcher shows it, such as `Personal`, and defaults to the one
Chromium calls `Default`.
`--dir` points at a non-standard user-data directory. `--restart` stops the running session, imports, and
starts it again; without it the command refuses while a daemon holds the profile. `--confirm` is required,
because the command asks macOS to unlock another application's Keychain item and decrypts that browser's
cookies. Only `chatgpt.com` and `openai.com` cookies are read, and Cloudflare's `cf_clearance` and `_cfuvid`
are deliberately left behind because they are bound to the browser that obtained them. The import is macOS
only. The result **shares** the source browser's session rather than copying it: signing out there ends it
in mini-edith too. See [decision 017](../decisions/017_imported_chatgpt_sessions.md).

If the cookies cannot be written, the import fails and puts the earlier sign-in back.

After writing the cookies, the import opens ChatGPT once in an ordinary window of the same browser mini-edith
uses, on mini-edith's ChatGPT profile, and closes it by itself once Cloudflare's check has passed there, usually
within 35 seconds. The session does the same whenever a page load lands on Cloudflare's "Just a moment..."
interstitial: it closes its own window, opens the ordinary one, and repeats the page load once the check has
passed. Playwright does not drive that window, so a check that wants a click can be completed there. A
clearance earned while mini-edith drives the page is rejected on the next launch, and the check never passes
under automation; see [decision 018](../decisions/018_chatgpt_cloudflare_check_outside_automation.md).

A daemon left running across an upgrade may speak an older wire protocol and refuse the commands it
does not recognise, naming the protocol it speaks and the one this mini-edith speaks. `stop` always ends such
a session: if the daemon refuses the request, mini-edith signals the process the ChatGPT profile lock names
and reports the pid it signalled. Start a fresh daemon with `serve` afterwards.

Web search is enabled by default. mini-edith selects ChatGPT's Web search control and verifies that the outgoing
turn carries the search hint; it fails rather than silently returning an uncited model-only answer when the
UI does not set that hint. The complete event stream is reassembled before output. Cited claim markers
become `[1]`, `[2]`, and so on, inline URL references become Markdown links, and the normal output ends with
a `Sources:` block. `--json` preserves the answer, structured citations, images, conversation ID, whether
search and archive were applied, whether the turn continued an existing conversation, and elapsed time.

## Answer images

A searched answer can show images from the web, such as product screenshots. Each one appears in the answer
as a Markdown image, `![title](url)`, and in an `Images:` block after `Sources:` with its title, pixel size,
image URL, and the page it came from; `--json` returns the same as `images`. `--images <dir>` also saves
them, as `<dir>/image-1.jpg`, `image-2.png`, and so on, creating the directory. `read --images` names them by
turn, `turn-2-image-1.jpg`, and `job <id> --images <dir>` saves a finished prompt job's images, which is
how `prompt --async` gets them. An existing file is refused unless `--force` is given; a failed image keeps
its row with the reason, the rest still save, and the command exits 1.

The images are fetched from `https://images.openai.com/static-rsc-…` only, without any ChatGPT cookie or
token, following no redirect, and only when the reply is an image under 32 MiB. See
[decision 023](../decisions/023_chatgpt_answer_images.md).

### Drawings in an answer

ChatGPT can draw in an answer, such as a mockup or a diagram. mini-edith rebuilds each drawing as an SVG file.
It is numbered with the answer's other images, `[drawing, image 1: <title>]` marks its place in the text,
and `--images <dir>` saves it as `image-1.svg`, or `turn-1-image-1.svg` from `read`. Under `--json` its
`url` is the whole file as a `data:` URL and `drawing` is `true`. A drawing that depends on a control in the
answer is shown as the page first shows it, and its title says so.

What mini-edith cannot rebuild leaves a marker, `[not shown here: …]`, that names it: sliders, checkboxes, and other
controls, charts built from boxes, colour swatches, icons, or a drawing that uses something mini-edith does not
draw, with the reason.

Drawings and markers are paragraphs of their own, after the paragraph, table, or list they belong to. Anything
whose place in the text is unclear is listed at the end of the answer, under a line saying so.

A saved SVG holds only shapes, text, and colours: no script, no link, and nothing loaded from elsewhere. See
[decision 024](../decisions/024_chatgpt_answer_drawings.md).

A prompt with no `--continue` starts a new conversation, so a previous answer never becomes hidden context.
`--continue` appends the next prompt to the daemon's most recently answered conversation instead, and
`--continue=<id>` appends to a specific one (the id `--json` reports as `conversationId`). A turn that fails
to land in the intended conversation fails before anything is sent, rather than silently answering in a
fresh one; a bare `--continue` with nothing yet remembered fails the same way, naming both ways out: prompt
once without it, or pass an explicit `--continue=<id>`. `--archive` asks ChatGPT to archive whichever thread
the turn landed in after the answer; archive failure is reported as `archived=false` and does not discard the
answer. Archive is not deletion. Use `--no-search` only for an explicitly model-only answer. The timeout
defaults to 300 seconds and accepts 1 through 3600 seconds. Prompts are serialized: a second caller waits
behind an in-flight turn because one browser page cannot safely interleave sends.

`--session <name>` keeps several threads addressable at once. The first prompt under a name binds it to a
fresh conversation, and every later prompt under that name continues that same thread, so two lines of work
can interleave without either one retargeting the other. A name must match `^[a-z0-9][a-z0-9._-]{0,63}$`,
which is what makes a forgotten name — `--session "how do I ..."` — a rejected name rather than a prompt
silently swallowed into one. `--session` with a bare `--continue` resolves against that session's binding
rather than a global one, `--new` rebinds the name to a fresh thread, and a name bound to a conversation
that is no longer reachable fails as rebindable instead of quietly starting a new thread. `mini-edith chatgpt
sessions` lists the bindings with each thread's current title. Bindings persist in
`<data root>/chatgpt-sessions.json`, mode `0600`, and survive a daemon restart; an unreadable file is
treated as empty rather than stopping the daemon. A prompt with neither `--session` nor `--continue` opens a
new thread. That thread is bound to the reserved name `default`, which is what
a bare `--continue` resolves against, so `default` appears in `mini-edith chatgpt sessions` alongside any names of
your own and a bare `--continue` survives a daemon restart.

mini-edith sends a prompt only while ChatGPT's composer holds exactly that text and `--timeout` has not passed. If
not, it clears the composer and fails, saying that nothing was sent. Every error after the send says that the prompt
may have been sent and names the command to look for it with; look there before you send it again ([decision 025](../decisions/025_chatgpt_prompt_entry.md)).

`--file <path>` uploads a file into the composer before the prompt is sent, and repeats for more: at most
20 files, each at most 20 MB and 50 MB together, with distinct base names. A relative path is read from the
current directory. A long transcript can go in the prompt or a file; either way 50 KB takes a few seconds to
enter. mini-edith waits until every upload has been processed and verifies that the outgoing turn carries each
file; a file that did not make it fails the command as `file <name> was not attached` instead of being
answered without it. `--json` adds `files`, the names the turn carried. `--file` works with `--continue` and
`--session` like any other prompt. Uploaded files are stored in the signed-in account's ChatGPT file library,
where a repeated name is numbered `name(2).ext`; archiving the conversation does not remove them. See
[decision 020](../decisions/020_chatgpt_file_upload.md).

`mini-edith chatgpt list` names the most recently updated conversations, newest first, with `--limit` (default
20, maximum 100) and `--offset`. `mini-edith chatgpt read <id>` prints one conversation as a transcript, and
`mini-edith chatgpt read --session <name>` reads that session's thread without retyping an id; exactly one of
the two is required. The id can also be given as the conversation's `https://chatgpt.com/c/<id>` URL, and so
can `--continue=`. A transcript can be read for a conversation mini-edith never created, including one started
by hand in the ChatGPT app. It contains only the user and assistant text turns on the live branch, with
citations resolved into the same `[1]`, `[2]` markers and `Sources:` block a live answer produces. Private
reasoning, reasoning recaps, tool output, thinking preambles, messages ChatGPT hides from the conversation,
and the branches left behind by edited prompts or regenerated answers are not rendered. `list`, `read`, and
`sessions` do not queue behind an in-flight prompt.

`mini-edith chatgpt image "<prompt>" --out <file>` generates one image and writes it to `--out`. The path is
required and is refused if it already exists unless `--force` is given, checked before the turn is sent so a
forgotten flag costs nothing. An image turn is slower than a prompt — roughly forty seconds — because the
event stream closes long before the picture exists: mini-edith sends the prompt through ChatGPT's Create image
tool, verifies the outgoing turn carries the image hint rather than silently becoming a text answer, then
polls the conversation's files until a ready image appears that the thread did not already hold. The bytes
are fetched through the signed download URL and checked against the size ChatGPT reported, so a truncated
transfer fails instead of writing a broken PNG. An image above 32 MiB is refused before it is fetched.
`--session`, `--continue`, `--archive`, and `--timeout` behave exactly as they do for `prompt`, and images
queue behind prompts in the same single-page queue. Normal output is the path, the size, the media type, the
pixel dimensions where ChatGPT reported them, and the conversation id; `--json` returns the same record. The
image data itself is never printed or logged — it exists only at `--out`. If the model answers in words
instead of drawing, the command fails with what it said rather than waiting out the timeout, and if a turn
produces more than one image, the first is written and the rest are named.

Prompt text and attached files are sent to OpenAI and the resulting conversation is stored in the signed-in
ChatGPT account. Never include credentials, OTPs, unrequested personal data, or production output that may
contain secrets. Automating the ChatGPT web interface may also trigger OpenAI rate limits, challenges, or
account restrictions; the area is intended for explicit interactive research, not unattended bulk use. See
[decision 011](../decisions/011_chatgpt_prompting.md), for `--continue`, [decision
012](../decisions/012_chatgpt_follow_up_prompting.md), for reads and named sessions, [decision
014](../decisions/014_chatgpt_conversation_reads_and_named_sessions.md), and for images, [decision
015](../decisions/015_chatgpt_image_generation.md).
