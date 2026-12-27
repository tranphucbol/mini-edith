# 020: ChatGPT File Upload

Status: Accepted

## Decision

`mini-edith chatgpt prompt "<text>" --file <path>` uploads each named file into the ChatGPT composer before the
prompt is typed, and sends them with the turn. `--file` repeats, up to 20 files. The CLI reads each path
relative to the caller's working directory through `context.cwd`, refuses a missing, non-regular, or empty
file, one over 20 MB, a total over 50 MB, and two files with the same base name, and sends each as
`{ name, mimeType, data }` with the bytes base64-encoded. The MIME type comes from the extension and falls
back to `application/octet-stream`.

`PromptRequest` carries `files?: readonly ChatGptFilePayload[]` and `PromptReply` carries `files: readonly
string[]`, the names the turn sent. The daemon validates the payload again in `parseRequest` (count,
base-name-only names, duplicates, MIME type, empty, per-file and total bytes), because the socket reaches it
without the CLI's checks.

The browser attaches through the composer's own control: **Add files and more** → **Add photos & files**
opens a file chooser, and `setFiles` hands it buffers, so nothing is written to disk. Attaching waits
until every file has been registered (`POST /backend-api/files`) and processed
(`POST /backend-api/files/process_upload_stream`), and until the composer shows one attachment tile per
file. An upload step answering an error status fails the turn before anything is typed; a selection that
starts no upload within 15 seconds fails with that message rather than waiting out the timeout.

What was sent is proven the way decisions 011 and 012 prove search and the conversation id: `readRequest`
reads `messages[0].metadata.attachments` back out of the outgoing conversation POST, and each requested
file must appear there exactly once. A missing one is `file <name> was not attached`; an extra one is an
error too. Attachment tiles left in the composer by an earlier failed turn are removed when the composer
is cleared, so they never ride along on the next prompt.

Uploading fixes long prompts. Typing goes character by character, so a 44,000-character transcript took
about nine minutes and a line over about 2,000 characters timed out. The same text uploaded as a file
attaches in about seven seconds. Decision 025 later replaced typing with pasting.

## Rationale — measurements

Measured on November 14, 2026.

**Network.** One file costs `POST /backend-api/files/upload_reservations` (not always sent; on one
follow-up it answered `429` and the file still uploaded and was sent), `POST /backend-api/files` with
`file_name`, `file_size`, `mime_type`, and `store_in_library: true`, a `PUT` of the bytes to a
`*.oaiusercontent.com` host answering `201`, `POST /backend-api/files/process_upload_stream`, and
`POST /backend-api/file_upload_action_suggestions`. The processing stream answers `200`; the page stops
reading it once the file is ready and the request then fails with `net::ERR_ABORTED` about two seconds
later. mini-edith therefore counts an aborted processing request that had already answered `200` as done, and
treats only the register, `PUT`, and processing calls as steps whose failure fails the upload.

**Outgoing turn.** The prompt's content stays `content_type: "text"`; the files ride in
`messages[0].metadata.attachments` as `{ id, library_file_id, mime_type, name, size, source: "local" }`.
`test/fixtures/chatgpt-attachments-request.json` is a sanitized copy of a two-file turn.

**Library names.** Uploads are stored in the account's file library. Uploading a name the library already
holds comes back numbered, `alpha(4).md`, `alpha(5).md`, both on the composer tile and in the outgoing
body. The attachment check accepts `stem(N).ext` for `stem.ext`, and the reply reports the caller's names.

**Count.** 11 and 20 files uploaded and were read correctly (attach 36.6 s and 16.4 s). Selecting 21 files
starts no upload at all, with no visible error, so 20 is the limit and the no-upload check exists. The
per-file and total byte caps are mini-edith's, bounding one socket frame, not chatgpt.com's.

**Long files.** A 52,608-byte transcript attached in 6.6 s and was answered correctly. For a file this
size ChatGPT inserts a tool message with the file's text and reads the rest through its Files tool, and the
event stream interleaves several messages. Each frame names its message with the stream index `c`;
`applyStream` in `src/services/chatgpt/delta.ts` applies each frame to the message `c` names, since ignoring it
splices answer text into the tool and commentary messages and returns fragments.

**File citations.** An answer drawn from an attached file can end with
`<FileCite ref="turn1file0" line_range_start={524} line_range_end={524}/>`. The model writes it as literal
text, with no `content_references` entry, and the web app draws it as a chip. Its `ref` names the file by
turn and position, not by name, so `resolveCitations` removes the tag, from live answers and transcripts
alike.

**Results.** A code word present only in the file came back correctly; two files (`.md` and
`.csv`) were combined correctly; a `--continue` turn with a second file answered from both turns' files;
the 52 KB transcript with search on found the one line holding the answer.

## Consequences

- Long or structured input goes in a file rather than the prompt text, and attaches in seconds.
- Every uploaded file is stored in the signed-in account's ChatGPT file library, not only in the
  conversation. Archiving a conversation does not remove it. The same rule as prompt text applies: never
  attach credentials, secrets, or private production output.
- `mini-edith chatgpt image` does not take files; reference-image editing is separate work.
- The 21-file refusal and the `upload_reservations` throttling are chatgpt.com behavior that may change.
  The no-upload check and the outgoing-body check turn either change into a loud failure.

### Library indexing is turned off

The web client asks `process_upload_stream` to index each upload for library retrieval (`index_for_retrieval:
true`), measured on November 20, 2026. The stream then reports `file.indexing.in_progress` every ten seconds
without reaching `file.processing.completed`; one run watched for five minutes. The composer tile stays on
**Processing** and the send button stays disabled, so a turn would wait out its timeout. With the flag set to
`false` the same upload completes in about three seconds and the file is still stored in the library.

- While attaching, mini-edith opens its own CDP session and pauses only `process_upload_stream` requests with
  `Fetch.enable`, resuming each with `index_for_retrieval` set to `false` and the rest of the body
  unchanged. `page.route` does not work here: in the held daemon it enabled interception for every URL on
  every session, one session answered "Session with given id not found", and the route never registered.
- If the CDP session cannot open, attaching continues with the request unchanged and logs a warning.
- The library can also stamp a repeated name with the upload time, `note(20261120-110902).md`, and
  the attachment tile shows that name. A tile name matches a file when the parenthesized suffix is digits or
  digits, a hyphen, and digits.
- The model still reads the whole file without indexing: a 50 KB transcript was summarized correctly.
