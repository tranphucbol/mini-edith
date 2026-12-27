import type {
  ChatGptContentReference,
  ChatGptGenUiComponentResult,
  ChatGptGenUiImage,
  ChatGptMessage,
  ChatGptMessageEnvelope,
  ChatGptRefId,
  ChatGptSearchResult,
} from "./delta.ts";
import { messageText } from "./delta.ts";
import { hasLostParts, lostParts, type LostPlace } from "./drawings.ts";

/**
 * Renders a reassembled answer into text a reader can trust, by resolving the citation sentinels the
 * model embeds into the prose.
 *
 * ChatGPT marks a cited claim with a private-use-area span, `\ue200<kind>\ue202<field>…\ue201`, and
 * describes it out of band in `content_references`. Left alone those spans render as invisible control
 * characters, so a naive extraction silently drops the only thing that makes a searched answer worth
 * more than an unsearched one: which sentence rests on which page. See
 * docs/decisions/011_chatgpt_prompting.md.
 */

/** Opens a citation span. */
const sentinelStart = "\ue200";
/** Closes a citation span. */
const sentinelEnd = "\ue201";
/** Separates the fields inside a span. */
const sentinelSeparator = "\ue202";

/** Matches any span, including the malformed remains of one, so no control character survives rendering. */
const sentinelPattern = /[\ue200-\ue206][^\ue200-\ue206]*(?:[\ue200-\ue206][^\ue200-\ue206]*)*?\ue201/gu;

/**
 * Matches a citation of an uploaded file, `<FileCite ref="turn1file0" line_range_start={524} … />`.
 *
 * The model writes it as literal answer text with no `content_references` entry, measured November 14,
 * 2026 on a turn reading an attached transcript; the web app draws it as a chip. Its `ref` names a file by
 * turn and position rather than by name, so it carries nothing a reader of the text can use. See
 * docs/decisions/020_chatgpt_file_upload.md.
 */
const fileCitePattern = /(?<![ \t])[ \t]*<FileCite\b[^<>]*\/>/gu;

/** A reference kind that is a marker rather than a citation, and carries nothing to show. */
const strippedKinds = new Set(["sources_footnote", "hidden"]);

export interface ChatGptCitation {
  /** The number rendered in the answer as `[n]`. */
  number: number;
  title?: string;
  url?: string;
  attribution?: string;
  /** `pub_date` as `YYYY-MM-DD`, when the source carried one. */
  published?: string;
}

/** One image an answer showed: found by the model's image search, or drawn in the answer itself. */
export interface ChatGptImage {
  /** The image itself: as OpenAI serves it, or for a drawing its whole SVG file as a `data:` URL. */
  url: string;
  title?: string;
  /** The page the image was found on. */
  page?: string;
  width?: number;
  height?: number;
  /** The image search that found it. */
  query?: string;
  /** Set only on an SVG that `drawings.ts` rebuilt, so nothing ChatGPT sends as a URL is ever taken for one. */
  drawing?: true;
}

export interface ChatGptAnswer {
  /** The answer with `[n]` markers spliced in and every sentinel removed. */
  answer: string;
  /** One entry per distinct cited source, in first-cited order. */
  citations: ChatGptCitation[];
  /** The images the answer showed, in answer order, each also named in `answer` at its place. */
  images: ChatGptImage[];
}

interface Splice {
  start: number;
  end: number;
  replacement: string;
}

/**
 * A reference whose text is a code block the web app draws as a widget.
 *
 * Its text is already the answer's own fenced block, so it is kept rather than spliced. Its indices
 * were also measured wrong — December 12, 2026, three `code_block` references on one answer pointed
 * 223 to 266 characters past their `matched_text` — and splicing them cut prose out of the middle
 * of sentences.
 */
const keptKinds = new Set(["client_defined_widget"]);

/** Gives each distinct source one number, in first-cited order. */
class CitationNumbers {
  readonly citations: ChatGptCitation[] = [];
  private readonly numberByKey = new Map<string, number>();

  number(source: { url?: string; title?: string; attribution?: string; pub_date?: number | null }): number {
    const url = cleanUrl(source.url);
    const key = url ?? `${source.attribution ?? ""}|${source.title ?? ""}`;
    // The same page cited twice keeps one number, so the sources list has no duplicates.
    let number = this.numberByKey.get(key);
    if (number === undefined) {
      number = this.citations.length + 1;
      this.numberByKey.set(key, number);
      this.citations.push({
        number,
        title: source.title,
        url,
        attribution: source.attribution,
        published: publishedDate(source.pub_date),
      });
    }
    return number;
  }
}

/**
 * Where a reference's span really is, or undefined when it cannot be found.
 *
 * The indices are trusted only when the text there is the reference's `matched_text`. A reference
 * whose span is a sentinel is distinctive enough to find elsewhere, so a misplaced one is moved to
 * the occurrence nearest its stated start; any other mismatch is left alone, because removing an
 * ordinary string at a guessed place corrupts the prose.
 */
function locate(text: string, reference: ChatGptContentReference, start: number, end: number): Splice | undefined {
  const matched = reference.matched_text;
  if (typeof matched !== "string" || matched === "" || text.slice(start, end) === matched) {
    return { start, end, replacement: "" };
  }
  // Clamped past the end of the text, as the trailing footnote reference was measured; nothing to remove.
  if (start === text.length) return { start, end: start, replacement: "" };
  if (!/[\ue200-\ue206]/u.test(matched)) return undefined;
  let best: number | undefined;
  for (let found = text.indexOf(matched); found !== -1; found = text.indexOf(matched, found + 1)) {
    if (best === undefined || Math.abs(found - start) < Math.abs(best - start)) best = found;
  }
  return best === undefined ? undefined : { start: best, end: best + matched.length, replacement: "" };
}

/**
 * A reference is a numbered citation only when it carries `items`.
 *
 * A `url` reference has no title, attribution, or publication date, so numbering it would add a sources
 * entry that says nothing; it becomes an inline link instead. This is a property of the data rather than a
 * preference: the two kinds were measured carrying `items.length` 1 and 0 respectively.
 */
function isNumbered(reference: ChatGptContentReference): boolean {
  return (reference.items ?? []).length > 0;
}

/**
 * Drops the `utm_source=chatgpt.com` ChatGPT appends to every cited URL.
 *
 * The parameter is attribution for OpenAI rather than part of the address, and `safe_urls` was measured
 * carrying both variants, so removing it yields the URL the page actually lives at.
 */
function cleanUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    parsed.searchParams.delete("utm_source");
    // `searchParams` re-encodes, so an emptied query must not leave a trailing `?`.
    if ([...parsed.searchParams].length === 0) parsed.search = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

function publishedDate(pubDate: number | null | undefined): string | undefined {
  if (typeof pubDate !== "number" || !Number.isFinite(pubDate)) return undefined;
  const date = new Date(pubDate * 1000);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString().slice(0, 10);
}

/** Splits a span into its fields, dropping the leading kind. */
function sentinelFields(matchedText: string | undefined): string[] {
  if (typeof matchedText !== "string") return [];
  const opened = matchedText.indexOf(sentinelStart);
  if (opened === -1) return [];
  const closed = matchedText.lastIndexOf(sentinelEnd);
  const body = matchedText.slice(opened + 1, closed === -1 ? undefined : closed);
  return body.split(sentinelSeparator).slice(1);
}

/** Renders a `url` reference as a Markdown link, matching the Markdown the answer already contains. */
function inlineLink(reference: ChatGptContentReference): string {
  const [title, href] = sentinelFields(reference.matched_text);
  const url = cleanUrl(href ?? reference.safe_urls?.[0]);
  if (!url) return title ?? "";
  return title ? `[${title}](${url})` : url;
}

/**
 * Resolves an answer's citations into rendered text plus a sources list.
 *
 * Two properties of the indices drive the implementation. They address the assembled text and span the
 * sentinel exactly, so replacements are spliced rather than pattern-matched; and `end_idx` can point past
 * the end of the text — a footnote reference was measured spanning `364..365` of a 364-character answer —
 * so every bound is clamped. Splices are applied in descending `start_idx` order, because replacing an
 * earlier span first invalidates every later offset.
 */
export function resolveCitations(
  envelope: ChatGptMessageEnvelope | undefined,
  onWarning?: (reason: string) => void,
): ChatGptAnswer {
  const fallback = envelope?.message?.metadata?.model_dil_v2?.fallbackMarkdown;
  if (envelope?.message && typeof fallback === "string" && fallback.trim() !== "") {
    return renderGenUi(envelope.message, fallback, onWarning);
  }

  const text = envelope ? messageText(envelope) : "";
  const references = envelope?.message?.metadata?.content_references ?? [];

  const numbers = new CitationNumbers();
  const splices: Splice[] = [];

  for (const reference of references) {
    if (typeof reference.start_idx !== "number" || typeof reference.end_idx !== "number") continue;
    if (keptKinds.has(reference.type ?? "")) continue;
    const clampedStart = Math.max(0, Math.min(reference.start_idx, text.length));
    const clampedEnd = Math.max(clampedStart, Math.min(reference.end_idx, text.length));
    const located = locate(text, reference, clampedStart, clampedEnd);

    // A reference still provisional when the stream ended cannot be rendered, only removed.
    if (reference.invalid === true || strippedKinds.has(reference.type ?? "")) {
      if (located) splices.push(located);
      continue;
    }

    if (!isNumbered(reference)) {
      if (located) splices.push({ ...located, replacement: inlineLink(reference) });
      continue;
    }

    // One reference can group several sources, and each earns its own number.
    const markers = (reference.items ?? []).map(
      (item) => `[${numbers.number({ ...item, url: item.url ?? reference.safe_urls?.[0] })}]`,
    );
    // A citation whose span cannot be found still marks its claim, inserted without removing anything.
    const { start, end } = located ?? { start: clampedStart, end: clampedStart };
    splices.push({ start, end, replacement: markers.join("") });
  }

  let answer = text;
  for (const splice of splices.sort((left, right) => right.start - left.start)) {
    answer = answer.slice(0, splice.start) + splice.replacement + answer.slice(splice.end);
  }

  // Any span the references did not describe is still an invisible control character to a reader.
  answer = removeLeftovers(answer);
  return { answer: answer.trim(), citations: numbers.citations, images: [] };
}

/** Removes what is still unreadable once every reference has been resolved. */
function removeLeftovers(answer: string): string {
  // Nothing past the last closer can match, and trying costs a scan to the end from every opener there.
  const end = answer.lastIndexOf(sentinelEnd) + 1;
  return (answer.slice(0, end).replace(sentinelPattern, "") + answer.slice(end)).replace(fileCitePattern, "");
}

/** Matches one complete sentinel span, capturing its kind and its separated fields. */
const spanPattern = /\ue200([^\ue200-\ue206]*)((?:\ue202[^\ue200-\ue206]*)*)\ue201/gu;

/** Matches a search or image reference a span names, `turn648604search2` or `turn743795image0`. */
const searchRefPattern = /turn\d+[a-z_]+\d+/gu;

function refKey(ref: ChatGptRefId | undefined): string | undefined {
  if (ref?.turn_index === undefined || !ref.ref_type || ref.ref_index === undefined) return undefined;
  return `turn${ref.turn_index}${ref.ref_type}${ref.ref_index}`;
}

function resolvedComponents(message: ChatGptMessage): ChatGptGenUiComponentResult[] {
  const results = message.metadata?.model_dil_v2?.appData?.opGenui?.componentResults ?? {};
  return Object.values(results).filter((result) => result.status === "resolved");
}

/**
 * The sources a `cite` span can name, by reference.
 *
 * A resolved `Cite` component's items come first: measured December 13, 2026, an answer named
 * `turn743795search0` while its `search_result_groups` entries carried `turn_index` 0, so only the
 * component's own `ref_id` matched. `search_result_groups` covers the answers whose citations were
 * not drawn as components.
 */
function citedSources(
  message: ChatGptMessage,
  components: ChatGptGenUiComponentResult[],
): Map<string, ChatGptSearchResult> {
  const byRef = new Map<string, ChatGptSearchResult>();
  for (const group of message.metadata?.search_result_groups ?? []) {
    for (const entry of group.entries ?? []) {
      const key = refKey(entry.ref_id);
      if (key) byRef.set(key, entry);
    }
  }
  for (const item of components.flatMap((result) => result.state?.items ?? [])) {
    if (!item.ref_id || !item.url) continue;
    byRef.set(item.ref_id, {
      url: item.url,
      title: item.title || undefined,
      attribution: item.source_label || undefined,
      pub_date: item.pub_timestamp,
    });
  }
  return byRef;
}

function asImage(image: ChatGptGenUiImage): ChatGptImage | undefined {
  if (!image.content_url) return undefined;
  const width = image.content_size?.width;
  const height = image.content_size?.height;
  return {
    url: image.content_url,
    title: image.title || undefined,
    page: cleanUrl(image.url),
    width: typeof width === "number" ? width : undefined,
    height: typeof height === "number" ? height : undefined,
    query: image.image_search_query || undefined,
  };
}

/** The images an `image_group` span asks for, by search query or by image reference. */
function imageRequest(field: string | undefined): { queries: string[]; refs: string[] } {
  const strings = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value.filter((entry) => typeof entry === "string")
        : [];
  try {
    const parsed = JSON.parse(field ?? "") as { query?: unknown; image_refs?: unknown };
    return { queries: strings(parsed.query), refs: strings(parsed.image_refs) };
  } catch {
    return { queries: [], refs: [] };
  }
}

/** The name an `entity` span shows, its second field: `["point_of_interest","Eiffel Tower",null,{…}]`. */
function entityName(field: string | undefined): string {
  try {
    const parsed = JSON.parse(field ?? "") as unknown;
    return Array.isArray(parsed) && typeof parsed[1] === "string" ? parsed[1] : "";
  } catch {
    return "";
  }
}

/**
 * Renders an answer written in the generative-UI format.
 *
 * Measured December 12, 2026: a long searched answer arrived as JSX-like markup — `<Cite ref=…/>`,
 * `<AsyncImage query=…/>`, `<Entity …/>`, and dozens of layout and form tags — with no
 * `content_references` describing any of it. The same message carries ChatGPT's own Markdown
 * rendition in `model_dil_v2.fallbackMarkdown`, written with the older sentinel spans: `cite` naming
 * search results by `turn<N><kind><K>`; `url` carrying a title and an address; `entity` carrying a
 * category and a name; and `image_group` naming the images, either by search query or, measured
 * December 13, 2026, by image reference in `image_refs`. The images and the cited sources sit in the
 * resolved components of `componentResults`.
 *
 * The rendition leaves out what the page draws or computes itself. `drawings.ts` finds those parts in
 * the markup, and they are added here as paragraphs of their own between its blocks, so taking those
 * paragraphs out again gives the rendition back unchanged.
 */
function renderGenUi(message: ChatGptMessage, fallback: string, onWarning?: (reason: string) => void): ChatGptAnswer {
  const numbers = new CitationNumbers();
  const components = resolvedComponents(message);
  const sources = citedSources(message, components);
  const available = components.flatMap((result) => result.state?.images ?? []);
  const images: ChatGptImage[] = [];

  const render = (_span: string, kind: string, rest: string): string => {
    const fields = rest.split(sentinelSeparator).slice(1);
    if (kind === "cite") {
      const refs = fields.join(" ").match(searchRefPattern) ?? [];
      return refs
        .map((ref) => sources.get(ref))
        .filter((entry): entry is ChatGptSearchResult => entry !== undefined)
        .map((entry) => `[${numbers.number(entry)}]`)
        .join("");
    }
    if (kind === "url") {
      const [title, href] = fields;
      const url = cleanUrl(href);
      if (!url) return title ?? "";
      return title ? `[${title}](${url})` : url;
    }
    if (kind === "entity") return entityName(fields[0]);
    if (kind === "image_group") {
      const { queries, refs } = imageRequest(fields[0]);
      const found = [
        ...queries.flatMap((query) => available.filter((image) => image.image_search_query === query)),
        ...refs.flatMap((ref) => available.filter((image) => (image.refs ?? []).some((each) => refKey(each) === ref))),
      ];
      const shown = found.map(asImage).filter((image): image is ChatGptImage => image !== undefined);
      images.push(...shown);
      return shown.map((image) => `![${image.title ?? ""}](${image.url})`).join("\n");
    }
    return "";
  };

  let lost: LostPlace[] = [];
  try {
    lost = lostParts(messageText({ message }), fallback);
  } catch (error) {
    // The answer itself is in hand, and it reads as it did before drawings were looked for.
    onWarning?.(error instanceof Error ? error.message : String(error));
  }

  // Rendered in order around each place, because drawings and search images share one numbering.
  let rendered = "";
  let from = 0;
  const added: { at: number; paragraph: string }[] = [];
  for (const place of lost) {
    const to = place.at ?? fallback.length;
    rendered += removeLeftovers(fallback.slice(from, to).replace(spanPattern, render));
    from = to;
    const lines = place.drawings.map(({ svg, title, width, height }) => {
      const url = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
      images.push({ url, title, width, height, drawing: true });
      return `[drawing, image ${images.length}: ${title ?? ""}]`;
    });
    if (place.missing.length > 0) lines.push(`[not shown here: ${place.missing.join(", ")}]`);
    if (place.at === undefined) lines.unshift("Also in this answer, at a place mini-edith could not determine:");
    added.push({ at: rendered.length, paragraph: lines.join("\n\n") });
  }
  rendered += removeLeftovers(fallback.slice(from).replace(spanPattern, render));

  const plain = rendered.trim();
  const trimmed = rendered.length - rendered.trimStart().length;
  const answer = added.reduceRight((text, { at, paragraph }) => {
    const offset = Math.min(Math.max(at - trimmed, 0), plain.length);
    const own = offset === plain.length ? `\n\n${paragraph}` : `${paragraph}\n\n`;
    return text.slice(0, offset) + own + text.slice(offset);
  }, plain);
  return { answer, citations: numbers.citations, images };
}

/** Matches a generative-UI component name the plain answer text carries when no rendition came with it. */
const genUiMarkupPattern = /<(?:Cite|AsyncImage|Entity|Link)\b/u;

/** Whether an answer is generative-UI markup that arrived without the Markdown rendition to read it by. */
export function lacksGenUiRendition(envelope: ChatGptMessageEnvelope | undefined): boolean {
  if (!envelope?.message) return false;
  const fallback = envelope.message.metadata?.model_dil_v2?.fallbackMarkdown;
  if (typeof fallback === "string" && fallback.trim() !== "") return false;
  const text = messageText(envelope);
  return genUiMarkupPattern.test(text) || hasLostParts(text);
}

/** Formats the sources block printed under an answer. Empty when nothing was cited. */
export function formatSources(citations: readonly ChatGptCitation[]): string {
  if (citations.length === 0) return "";
  const lines = citations.map((citation) => {
    const attribution = citation.attribution ? `${citation.attribution} — ` : "";
    const published = citation.published ? ` (${citation.published})` : "";
    const title = citation.title ?? citation.url ?? "";
    return `[${citation.number}] ${attribution}${title}${published}\n    ${citation.url ?? ""}`;
  });
  return `Sources:\n${lines.join("\n")}`;
}

/** Formats the images block printed under an answer. Empty when the answer showed none. */
export function formatImages(images: readonly (ChatGptImage & { path?: string; error?: string })[]): string {
  if (images.length === 0) return "";
  const lines = images.map((image, index) => {
    const size = image.width && image.height ? ` (${image.width}×${image.height})` : "";
    const source = !image.drawing ? image.url : image.path ? "SVG drawing" : "SVG drawing; --images <dir> saves it";
    const page = image.page ? `\n    from ${image.page}` : "";
    const saved = image.path ? `\n    saved to ${image.path}` : image.error ? `\n    not saved: ${image.error}` : "";
    return `[${index + 1}] ${image.title ?? image.query ?? ""}${size}\n    ${source}${page}${saved}`;
  });
  return `Images:\n${lines.join("\n")}`;
}
