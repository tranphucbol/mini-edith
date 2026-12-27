# 026: Gemini Prompt Entry

Status: Accepted

## Decision

mini-edith puts a Gemini prompt into the composer in one step, and sends it only while the composer holds the whole
prompt. What it sends is not always exactly the prompt: Gemini's editor marks list-like lines that are not a list
with an invisible zero-width space at their start, also inside code and YAML. Only `--file` keeps text exact.

- **Entry.** The prompt is written to the `value` of the page's `rich-textarea` element, which is the text the
  page sends. An account without Gemini's rich editor has no `value`; its Quill editor's `setText` is used
  instead. Either replaces the whole content, so a draft Gemini restored does not stay in front of the prompt.
- **Lists.** Gemini's editor tidies lists: `* a` becomes `- a`, and indented YAML loses its indentation. A
  prompt that comes back changed is entered once more with a zero-width space before each line that looks like
  a list item. That is the editor's own mark for plain text, which it adds to such a line by itself. Other
  prompts, plain `- a` lists among them, carry no mark.
- **Check.** Directly before the one Enter, the content is read back the same way and compared with the prompt.
  Only the editor's own changes are allowed: the form of a line break, line breaks at the very end, decomposed
  letters, which it composes, and that mark. A missing or left-over file refuses the prompt too.
- **Chips.** A Docs link, a Drive link, or `@Gmail` is drawn as a chip with a title, but `value` holds the text
  it was made from, so chips are compared like any other text.
- **Timeout.** Nothing is sent once `--timeout` has passed since the turn began, uploads included. The answer
  then has `--timeout` of its own, as before.
- **Refusal.** The composer is cleared, files included, and the turn fails with an `UPSTREAM_ERROR` that says
  nothing was sent. It gives the two lengths and the first line that differs, never the text.
- **After the Enter.** Every error says that the prompt may have been sent, and never advises a rerun. When the
  daemon stops, the waiting command cannot know how far the turn got, so it says the same, and so does the job
  that was running, now `lost`. A job that was still queued was not sent, and says nothing of the kind. ChatGPT
  shares the job code and gets the same warning.

Prompts, follow-ups, prompts with files, and jobs all go this way. `promptLoss` still checks Gemini's record
afterwards, no more strictly than before. It and the wait for the answer now accept decomposed accented letters,
and the wait accepts a numbered list both with its numbers and without them, as Gemini draws most lists.

## Rationale

mini-edith typed key by key and pressed Enter without looking. Measured on December 26, 2026 on gemini.google.com
without sending:

- A line of 3,599 characters ran into Playwright's 30 s limit and left 2,698 characters behind. Gemini keeps
  such a draft for 14 days and restores it, and the next prompt was typed after it.
- With the focus taken away for a moment, 38 of 119 characters were in the composer at the Enter.
- `- a`, `- b`, `- c` became `- a`, `- - b`, `- - c`, because the editor continues a list by itself. `@Gmail` as
  the last word opened a menu that takes the Enter.
- The composer silently drops everything past 1,000,000 characters. The page's code sets 32,000 for models
  outside its advanced group; the tested account offers none.

Writing the value was exact, with the changes named above, for 55 prompts, among them 50,000 characters on
one line, 3,000 lines, Docs and Drive links, `@` and `/` at a line start, lists, YAML, code fences, both forms of
accented letters, and emoji. ChatGPT's paste (decision 025) was not reused: Gemini inserts a paste later, adds a space
after a Docs link at the end, and also tidies lists.

## Consequences

The entry was measured on the live site without sending. The checks, the send, and the errors were tested against a
simulated page only; no prompt was sent to Gemini with this change before version 0.2.0.

A prompt over the model's limit fails before it is sent, with advice to shorten it or use `--file`.

The check is strict on purpose. If Gemini changes its composer, prompts fail with this error until mini-edith is
updated, instead of being sent changed.

In the plain editor, `@Gmail` stays ordinary text, where typing it key by key made it a mention.
