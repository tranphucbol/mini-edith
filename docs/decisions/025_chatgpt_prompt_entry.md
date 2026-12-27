# 025: ChatGPT Prompt Entry

Status: Accepted

## Decision

mini-edith pastes a ChatGPT prompt into the composer as plain text, and sends it only while the composer still
holds exactly that prompt.

- **Entry.** `enterPrompt` dispatches paste events carrying `text/plain`, with Shift held, which is how the
  page recognises "paste as plain text". The prompt is cut into pieces of at most 4,000 characters, pasted one
  after the other in a single page call. No Enter is pressed, so a line break cannot send the prompt.
- **Check.** Directly before every attempt to submit, the composer's text is read back, one line per
  paragraph, and compared with the prompt. Only the editor's own changes are allowed: the form of a line break,
  a non-breaking space for a space, and white space before the first character, where a tool's pill ends. The
  number of attached files must match too.
- **Timeout.** Nothing is sent once `--timeout` has passed, and an attempt waits for the send button no longer
  than the time left. A prompt sent just before the end can still time out waiting for its answer.
- **Refusal.** In each of these cases the composer is cleared, attached files included, and the turn fails with
  an `UPSTREAM_ERROR`. Before the first attempt it says that nothing was sent. A mismatch gives the two lengths
  and the first line that differs, never the text itself.
- **After the first attempt.** Every error, up to a missing answer or an image that cannot be fetched, says that the
  prompt may have been sent. It names the command that shows the conversation and never advises a rerun.
- **Clearing.** A clear focuses the composer instead of clicking it and repeats until the composer is empty.
  When an earlier draft or file stays, the turn fails before the prompt is entered.

Prompts, follow-ups, prompts with files, jobs, and image prompts all go this way. `promptLoss` still checks
the outgoing request afterwards: the prompt's letters and digits must all be in it, in order.

## Rationale

A long prompt was once seen to arrive without its end; the cause was not traced. mini-edith typed 12 ms a character
and never looked at the composer before sending, so a loss there could go out unnoticed. In a local reproduction, text typed
while another element held the focus was missing from the message.
`promptLoss` accepted 90% of the letters a to z and digits, so a short loss could even pass as a success. It
also reported whole prompts as cut when text followed a URL, which invited sending them again.

Measured on December 26, 2026 on chatgpt.com, without sending, by comparing the prompt with the text the page
had ready to send:

- `keyboard.insertText` shows the right text in the composer. One URL in it becomes a link, though, and one
  link makes the page escape the Markdown and code of the whole prompt.
- An ordinary paste is sent exactly as given, unless a pasted piece is nothing but a URL, which becomes a link
  too. With Shift held, every case was exact: URLs, code fences, lists, accented letters, emoji, lines starting with
  `/` or `@`, and lengths up to 49,999 characters on one line or 3,119, in a new thread and in an existing
  conversation.
- An ordinary paste of 10,000 UTF-16 units or more becomes an uploaded file. With Shift held, 10,000 characters
  in one paste stayed text. The pieces, at most 8,000 units each, are a precaution.
- Entering and reading back 49,999 characters took 3 to 5 seconds.

The comparison comes before every attempt because an attempt can change the text: an Enter taken by an open
`@` list puts a list entry into the prompt.

A click could not clear a long draft, because the page's headline then covers the composer's centre, and a
select-all inside a code block selects only that block.

## Consequences

The entry was measured on the live site without sending. The checks, the send, and the errors were tested against a
simulated page only; no prompt was sent to ChatGPT with this change before version 0.2.0.

ChatGPT receives a prompt's Markdown and code as written.

The check is strict on purpose. If ChatGPT changes its composer so that it rewrites pasted text, prompts fail
with this error until mini-edith is updated, instead of being sent changed.
