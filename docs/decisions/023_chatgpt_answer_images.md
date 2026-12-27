# 023: ChatGPT Answer Formats and Images

Status: Accepted

## Decision

`mini-edith chatgpt prompt`, `mini-edith chatgpt read`, and `mini-edith chatgpt job` render every answer
format ChatGPT was measured storing, return the images a searched answer shows, and can save those images:

```sh
mini-edith chatgpt prompt "<prompt>" [--images <dir> [--force]]
mini-edith chatgpt read <conversation-id|url> [--images <dir> [--force]]
mini-edith chatgpt job <id> [--wait] [--images <dir> [--force]]
```

- **Generative-UI answers.** When an assistant message carries `metadata.model_dil_v2.fallbackMarkdown`,
  the answer is rendered from that Markdown rather than from `content.parts`, which holds JSX-like
  component markup (`<Cite ref=…/>`, `<AsyncImage query=…/>`, `<Entity …/>`, and layout and form tags).
  Its sentinel spans resolve as follows: `cite` names search results as `turn<N><kind><K>`, numbered
  through the `ref_id` of a resolved `Cite` component's items, else through
  `metadata.search_result_groups[].entries[].ref_id` (one answer's groups carried `turn_index` 0 while its
  spans named turn 743795, so the component wins); `url` becomes a Markdown link; `entity` becomes its
  name, the second field of its JSON array; `image_group` becomes one `![title](url)` line per image of a
  resolved `AsyncImage` component in `model_dil_v2.appData.opGenui.componentResults` whose
  `image_search_query` matches the group's `query`, or whose `refs` match its `image_refs`. Anything else
  is dropped.
  When a prompt's stream carries the markup without the rendition, the daemon reads the stored message
  with the same id from the conversation once; a failed read keeps the streamed text and logs a warning.
- **References are verified before they are spliced.** A `content_references` entry removes or replaces
  text only when the text at its `start_idx..end_idx` is its `matched_text`. A sentinel span found
  elsewhere is moved to the occurrence nearest the stated start; any other mismatch is left alone, and a
  numbered citation whose span cannot be found is still marked at its start without removing anything.
  `client_defined_widget` references, ChatGPT's code-block widgets, are never spliced.
- **Hidden messages are not turns.** `read` skips an assistant message with
  `metadata.is_visually_hidden_from_conversation: true`.
- **Images.** Each answer carries `images`: the image URL, title, source page, pixel size, and search query,
  printed as an `Images:` block after `Sources:` and returned under `--json`.
- **Saving.** `--images <dir>` downloads each image to `<dir>/image-<n>.<ext>` (`read` writes
  `turn-<t>-image-<n>.<ext>`), creating the directory, one image at a time, the extension taken from the
  response's content type. An existing file is refused unless `--force`; a failed image keeps its row with
  an error, the others still save, and the command exits 1. `--images` with `prompt --async` is refused,
  pointing at `job --images`; `job --images` on an image job and `--out` with `--images` are refused.
- **The image door.** `src/core/http/openai-images.ts` is a browserless transport that admits exactly
  `GET https://images.openai.com/static-rsc-…`, with no credential (`credentials: "omit"`, no `Cookie`, no
  `Authorization`), the request fingerprint, `redirect: "manual"` with every 3xx refused, an `image/*`
  content type, and a 32 MiB cap checked against `Content-Length` and while reading.
  `test/core/http/openai-images.test.ts` pins it.
- **Conversation URLs.** `read` and `--continue=` accept `https://chatgpt.com/c/<id>` (also under
  `chat.openai.com` and a GPT's `/g/<gpt>/c/<id>`) and use the id.

## Rationale

Two answers measured on December 12, 2026 showed how a plain read of `content.parts` loses content without
saying so.

A searched answer of 78,587 characters was stored as generative-UI markup. Its parts hold the markup itself:
six `<AsyncImage>` tags, 27 `<Cite>` tags whose references resolved to nothing, and the
layout tags around them. The same message carried ChatGPT's own Markdown rendition, 57,692 characters and
complete, written in the sentinel format mini-edith parses, and every one of its 33 search references
resolved through `search_result_groups`. Converting the markup directly would mean interpreting dozens of
interactive components, including inline JavaScript handlers; the rendition is what ChatGPT itself falls
back to when a component is unavailable.

The six images were in `componentResults`, each with a public `images.openai.com/static-rsc-4/…` URL that
answered 200 `image/jpeg` without a cookie. Measured downloads took 76-291 ms for 29-169 KB each, so no
browser and no ChatGPT credential is needed, and none is sent: a transport that cannot carry a credential
cannot leak one.

A 35,207-character answer spliced at its stated offsets comes back 400 characters short, with sentences cut
mid-word: its three `client_defined_widget` references pointed 223-266 characters past the code blocks their
`matched_text` held. The code blocks were already part of the answer, so
those references have nothing to render, and checking `matched_text` before every splice stops a wrong
index from deleting text.

Both conversations also held a second final message repeating the answer's second half, marked
`is_visually_hidden_from_conversation`; the ChatGPT page does not show it, and
reading it would add an extra turn.

## Consequences

Answers that use the generative-UI format lose their interactive components (toggles, forms, entity
cards) and keep ChatGPT's own Markdown for them. That Markdown was later measured leaving out drawings and
computed parts without a trace; decision 024 restores or marks them. A prompt whose
stream lacks the rendition costs one extra conversation read.

Images are referenced by URL in the answer text, so Markdown viewers show them without `--images`.

The format is undocumented and was measured once. If ChatGPT stops storing `fallbackMarkdown`, the
markup reappears in the answer rather than being lost, and `lacksGenUiRendition` is the place to start.
