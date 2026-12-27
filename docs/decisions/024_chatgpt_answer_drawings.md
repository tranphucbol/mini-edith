# 024: ChatGPT Answer Drawings

Status: Accepted

## Decision

`chatgpt prompt`, `read`, and `job` return the drawings inside a generative-UI answer (decision 023) as
standalone SVG files, and mark what they cannot rebuild.

- **Source.** The answer text still comes from `model_dil_v2.fallbackMarkdown`. Drawings come from the markup
  in `content.parts`, where each is an `<svg>` template with JSX attributes, `{…}` expressions, and `{#each}`
  and `{#if}` blocks. The compiled JavaScript stored beside it is never read.
- **Evaluation.** `template-expression.ts` parses a closed subset: numbers, strings, template strings,
  booleans, `null`, arrays, names, indexing an array by whole number, arithmetic, comparison, `!`, `&&`,
  `||`, and the ternary. There is no property access, call, assignment, or object, and no `eval` or
  `Function`. Names resolve to loop variables and to the answer's own `{@body const …}` values; a
  `DIL.useState` value counts as its initial value, and the drawing's title then says "in its initial state".
- **Output.** `drawing-svg.ts` writes a new file from a list of allowed elements, attributes, and value
  shapes. `url()` may only name an id in the same file. Event handlers and accessibility attributes are
  dropped; anything else off the list refuses the whole drawing. The file gets a size, a background taken
  from the box around the drawing, a value for `currentColor`, and a sans-serif font.
- **Limits.** All of one answer's drawings share one budget of 1,000,000 evaluated steps and handled
  characters and one of 1 MiB written, because many small drawings cost as much as a large one. An answer has
  at most 250,000 characters of markup and 200 drawings and markers, and 32 levels of nesting in a drawing.
  Input a loop can repeat is charged before it is handled, dropped characters and skipped attributes included.
  Almost everything else reads the answer a fixed number of times. The exception is a background given as an
  expression, which is parsed again for each drawing on it, so at most 200 times. The aim is under a second of
  the daemon's one thread for an answer of the largest size. What the budgets or the number of parts cut off is marked. A tag, brace, or
  code span past its own length limit is read as text.
- **Prose.** A tag or block that never closes is text, as in `List<String>`. Outside a drawing a brace is text
  too, as in `$x_{a'}$`, unless it opens a template block, a declaration, or a comment, or directly follows a
  tag, where the page computes its words.
- **Markers.** What cannot be shown at one place leaves one `[not shown here: …]` there: a refused drawing with
  its reason, controls, template blocks, colour swatches, and icons. Titles and names taken from the answer
  are shortened and lose control and private-use characters. Answer text between two lost parts gives each
  its own marker.
- **Missing drawings.** The `<svg` openings with attributes in the markup are counted against those drawn,
  marked, commented out, or shown as text by the rendition. If any are left over, one "a drawing" marker is
  listed at the end, whatever form hid them from the reader of the markup.
- **Placement.** A part goes where the words before and after it occur, once each in the markup and in the
  rendition, in order and close together. Otherwise it is listed at the end of the answer under a line saying
  its place could not be determined. Where the element holding it begins is not used instead: an element can
  wrap many sections, and the part would show in the wrong one.
- **Insertion.** Drawings and markers are paragraphs of their own, added only between two blocks of the
  rendition: after the whole paragraph, table, list, or code block the part belongs to. Taking them out again
  gives the rendition back byte for byte, except for the corrupt rendition under the known limits below.
- **Failure.** If looking for drawings fails, the answer is returned without them and the daemon logs a warning.
- **Delivery.** Drawings join `images` in the order the text shows them, with the file as a `data:image/svg+xml` URL and
  `drawing: true`. `--images <dir>` writes them as `.svg` under the existing names and rules. Only an entry
  with `drawing` is decoded, so a `data:` URL ChatGPT sends is never saved.

## Rationale

A research answer measured on December 26, 2026 held six drawings, and `read` printed none of them. Its
rendition contained no trace of one, so the reader could not tell that the text referred to a missing picture.
Every drawing used templates, so copying the `<svg>` source would have saved files no browser draws.

An answer can carry text from any web page the model read, so its markup is untrusted. Writing the file from
an allowlist leaves nothing to strip and miss. Refusing a drawing whole is preferred over drawing it without
a part, because an incomplete diagram reads as a complete one.

Rendering the page's own component in a browser would reproduce the controls too, but it would run code from
the answer.

## Consequences

`url` in the `--json` output's `images` can now be a `data:` URL, and `drawing` tells the two apart.

Charts built from boxes, icons, and controls are marked, not redrawn. A value the page computes inside
ordinary text is still missing without a marker, because in the markup it cannot be told apart from a formula.
A drawing in the middle of a list or a long paragraph shows after it, not inside it. Drawings follow the light theme unless the box around them says dark.

Known limits: a drawing between two lists in a row goes after the second, and one can land inside `$$` maths, a
`<pre>` holding a blank line, or a fence the rendition never closes. Prose naming `<svg>` outside code can cost
one extra read of the conversation when the answer has no rendition.

Icon markers count towards the 200 drawings and markers of one answer. A drawing after 200 separate icons is
therefore not drawn, only covered by the marker "further drawings and parts" at the end.

Text near a drawing can differ from what mini-edith printed before if the rendition is already corrupt: an unfinished
`<FileCite` tag holds a stray citation control character whose closer comes after a blank line. The cause is that
`paragraphBreaks` hides such tags and spans in a different order than the cleanup removes them. Do not split its
pattern into two steps to fix this: in a test on the same random inputs that raised the failures from 3 to 43.

The format is undocumented. A drawing that uses a new element, attribute, or expression becomes a marker
naming it, which is where to extend the lists. An answer without any of these parts renders as before.
