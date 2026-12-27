import { parseSvg, renderSvg, type DrawingSurface, type RenderedDrawing } from "./drawing-svg.ts";
import { fenceEnd, tokenizeMarkup, type MarkupAttribute, type MarkupToken } from "./markup.ts";
import { Budget, parseTemplateExpression, type TemplateValue } from "./template-expression.ts";

/**
 * Finds what ChatGPT's Markdown rendition of a generative-UI answer leaves out, and where it belonged.
 *
 * The rendition drops every drawing and every value a control or a repeated block computes, without a
 * trace. The markup beside it still holds them, so drawings are rebuilt from there and the rest is
 * marked. See docs/decisions/024_chatgpt_answer_drawings.md.
 */

/** Everything lost at one place. */
export interface LostPlace {
  /** An offset between two blocks of the rendition, or undefined when the text around it settles none. */
  at?: number;
  drawings: RenderedDrawing[];
  /** What cannot be shown, in a reader's words. */
  missing: string[];
}

/** Several times the longest answer measured, 55,233 characters. */
const maxLength = 250_000;
const maxParts = 200;
const maxMissingNamed = 8;

/** A quick look for anything `collect` could report. */
const lostPartPattern = /<(?:svg|box|icon)\b|\{#[a-z]|\son[A-Z]/u;

/** The markup's tokens, or undefined when it is too long or too tangled to read. */
function tokensOf(markup: string, budget: Budget): MarkupToken[] | undefined {
  if (!lostPartPattern.test(markup)) return [];
  if (markup.length > maxLength) return undefined;
  try {
    return tokenizeMarkup(markup, budget);
  } catch {
    return undefined;
  }
}

/** Whether the markup holds a drawing or a control, either of which a reader of the raw text would miss. */
export function hasLostParts(markup: string): boolean {
  const tokens = tokensOf(markup, new Budget());
  return tokens?.some((token) => token.kind === "open" && (token.name === "svg" || isControl(token))) ?? true;
}

/** What the rendition lost, in its order, with what has no certain place last. */
export function lostParts(markup: string, rendition: string): LostPlace[] {
  const budget = new Budget();
  const tokens = tokensOf(markup, budget);
  if (tokens?.length === 0) return [];
  if (tokens === undefined || rendition.length > maxLength) {
    return [{ drawings: [], missing: ["drawings and interactive parts, because the answer is too long to search"] }];
  }
  const { parts, text, complete, svgCount } = collect(tokens, budget);
  // Whatever hid a drawing from the walk, one neither handled there nor shown as text here is lost.
  const isMissingDrawing = countSvg(markup) > svgCount + countSvg(rendition);
  if (parts.length === 0 && !isMissingDrawing) return [];
  const place = placer(
    parts.map((part) => part.position),
    text,
    rendition,
  );
  const places = new Map<number | undefined, LostPlace>();
  const add = (at: number | undefined, part: Pick<FoundPart, "drawing" | "missing">): void => {
    const found = places.get(at) ?? { at, drawings: [], missing: [] };
    places.set(at, found);
    if (part.drawing) found.drawings.push(part.drawing);
    found.missing.push(...part.missing);
  };
  for (const part of parts) add(place(part.position), part);
  if (isMissingDrawing) add(undefined, { missing: ["a drawing"] });
  if (!complete) add(undefined, { missing: ["further drawings and parts"] });
  return [...places.values()]
    .sort((left, right) => (left.at ?? Infinity) - (right.at ?? Infinity))
    .map((found) => ({ ...found, missing: named(found.missing) }));
}

function named(missing: readonly string[]): string[] {
  const distinct = [...new Set(missing)];
  return distinct.length > maxMissingNamed ? [...distinct.slice(0, maxMissingNamed), "more"] : distinct;
}

/** How many `<svg` openings with attributes a text holds, however it writes the `<`. A bare `<svg>` names the tag. */
function countSvg(text: string): number {
  return text.match(/(?:<|&lt;)svg\s+[^\s/>]/gu)?.length ?? 0;
}

const characters = new Intl.Segmenter();

/**
 * One short line of ordinary text: no control character but the joiner inside an emoji, no sentinel
 * character ChatGPT gives a meaning, and no character cut in half.
 */
function plainText(text: string, length = 120): string {
  const line = text.replace(/(?:[^\P{C}\u200d]|\s)+/gu, " ").trim();
  if (line.length <= length) return line;
  let short = "";
  for (const { segment } of characters.segment(line.slice(0, length * 2))) {
    if (short.length + segment.length > length) break;
    short += segment;
  }
  return short;
}

interface FoundPart {
  position: number;
  drawing?: RenderedDrawing;
  missing: string[];
}

/** An element or template block still open; `end` is the index of its closing token. */
interface OpenElement {
  end: number;
  inBlock: boolean;
  /** The nearest such attributes, its own or those of an element around it. */
  theme?: MarkupAttribute;
  background?: MarkupAttribute;
}

/** The page's surface for an answer in its light theme, where nothing around a drawing says otherwise. */
const plainSurface: DrawingSurface = { background: "#ffffff", color: "#0d0d0d" };
const darkSurface: DrawingSurface = { background: "#212121", color: "#ffffff" };

const colorPattern = /^(?:#[\da-f]{3,8}|rgba?\([\d .,%/]+\))$/iu;

/** The closing token of each tag and block that has one. What never closes, as in `List<String>`, is prose. */
function closings(tokens: readonly MarkupToken[]): Map<number, number> {
  const ends = new Map<number, number>();
  const open: { name: string; index: number }[] = [];
  const counts = new Map<string, number>();
  const count = (name: string, change: number): void => void counts.set(name, (counts.get(name) ?? 0) + change);
  for (const [index, token] of tokens.entries()) {
    const [, sign, block] = (token.kind === "brace" && /^([#/])([a-z]+)/u.exec(token.value)) || [];
    const name = token.kind === "open" || token.kind === "close" ? token.name : `#${block}`;
    if (sign === "#" || (token.kind === "open" && !token.selfClosing)) {
      open.push({ name, index });
      count(name, 1);
    } else if ((sign === "/" || token.kind === "close") && counts.get(name)) {
      for (let top = open.pop(); top; top = open.pop()) {
        count(top.name, -1);
        if (top.name !== name) continue;
        ends.set(top.index, index);
        break;
      }
    }
  }
  return ends;
}

/** Walks the markup once, collecting its lost parts, each at its position in the comparable text. */
function collect(
  tokens: readonly MarkupToken[],
  budget: Budget,
): { parts: FoundPart[]; text: string; complete: boolean; svgCount: number } {
  const parts: FoundPart[] = [];
  const constants = new Constants(budget);
  const ends = closings(tokens);
  const open: OpenElement[] = [];
  let text = "";
  let heading = "";
  let complete = true;
  /** The `<svg` openings drawn, marked, or commented out, as `countSvg` counts them. */
  let svgCount = 0;
  /** Names everything lost since the last text, so that one place has one marker. */
  let marker: FoundPart | undefined;

  const add = (part: () => Pick<FoundPart, "drawing" | "missing">): FoundPart | undefined => {
    if (parts.length >= maxParts) {
      complete = false;
      return undefined;
    }
    const found = { position: text.length, ...part() };
    parts.push(found);
    return found;
  };
  const lose = (what: string): void => {
    if (marker?.position === text.length) marker.missing.push(what);
    else marker = add(() => ({ missing: [what] }));
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (open.at(-1)?.end === index) open.pop();
    if (token.kind === "text" || token.kind === "code") {
      if (token.kind === "text") heading = lastHeading(token.value) ?? heading;
      // Inside a template block a brace is a value the page computes, not words of the answer.
      text += comparable(open.at(-1)?.inBlock ? token.value.replace(/\{[^{}]*\}/gu, " ") : token.value).text;
      continue;
    }
    if (token.kind === "close") continue;
    if (token.kind === "comment" || (token.kind === "brace" && token.value.startsWith("/*"))) {
      svgCount += countSvg(token.value);
      continue;
    }
    const around = open.at(-1);
    const inBlock = around?.inBlock ?? false;
    const end = ends.get(index);

    if (token.kind === "brace") {
      if (end !== undefined) {
        lose("a repeated or conditional part");
        open.push({ ...around, end, inBlock: true });
      } else if (token.value.startsWith("#")) text += comparable(token.value).text;
      else if (!inBlock) constants.declare(token.value);
      continue;
    }
    // One never closed is prose if the rendition shows it, and otherwise found missing by its count.
    if (token.name === "svg" && end !== undefined) {
      const content = tokens.slice(index + 1, end + 1);
      for (const part of [token, ...content]) {
        if ("value" in part) svgCount += countSvg(part.value);
        else if (part.kind === "open" && part.name === "svg" && part.attributes.length > 0) svgCount += 1;
      }
      // One inside a template block may be drawn several times or not at all; the block has its own marker.
      if (inBlock) lose("a drawing");
      else {
        const title = heading;
        add(() => drawingOf(token.attributes, content, around, constants, title));
      }
      index = end;
      continue;
    }
    if (isControl(token)) lose("interactive controls");
    // One repeated by a template block is part of what that block's marker already says.
    if (!inBlock && isColorSwatch(token, tokens[index + 1])) lose("colour swatches");
    if (!inBlock && token.name === "icon") {
      lose(plainText(`icon ${attributeNamed(token, "name")?.text ?? ""}`, 40));
    }
    if (/^AsyncImage/u.test(token.name)) text += imageMark;
    if (end !== undefined) {
      const theme = attributeNamed(token, "theme") ?? around?.theme;
      const background = attributeNamed(token, "background") ?? around?.background;
      open.push({ end, inBlock, theme, background });
    }
    // As in `List<String>`, whose words the rendition keeps.
    else if (!token.selfClosing && token.attributes.length === 0) text += comparable(token.name).text;
  }
  return { parts, text, complete, svgCount };
}

function attributeNamed(token: Extract<MarkupToken, { kind: "open" }>, name: string): MarkupAttribute | undefined {
  return token.attributes.find((attribute) => attribute.name === name);
}

function isControl(token: Extract<MarkupToken, { kind: "open" }>): boolean {
  return token.attributes.some((attribute) => /^on[A-Z]/u.test(attribute.name));
}

/** An empty box that is nothing but its colour, as a legend draws one. */
function isColorSwatch(token: Extract<MarkupToken, { kind: "open" }>, next: MarkupToken | undefined): boolean {
  if (token.name !== "box" || !attributeNamed(token, "background")) return false;
  return token.selfClosing || (next?.kind === "close" && next.name === "box");
}

function drawingOf(
  attributes: readonly MarkupAttribute[],
  content: readonly MarkupToken[],
  around: OpenElement | undefined,
  constants: Constants,
  heading: string,
): Pick<FoundPart, "drawing" | "missing"> {
  try {
    constants.usedState = false;
    const children = parseSvg(content);
    const drawing = renderSvg({ attributes, children }, constants, surfaceOf(around, constants));
    const title = plainText(drawing.title ?? heading) || "untitled";
    const shown = constants.usedState ? `${title} (in its initial state)` : title;
    return { drawing: { ...drawing, title: shown }, missing: [] };
  } catch (error) {
    return { missing: [`a drawing (${plainText(error instanceof Error ? error.message : String(error))})`] };
  }
}

/** The colours the page shows a drawing on, from the elements around it. */
function surfaceOf(around: OpenElement | undefined, constants: Constants): DrawingSurface {
  const base = around?.theme?.text === "dark" ? darkSurface : plainSurface;
  const attribute = around?.background;
  if (!attribute) return base;
  const value = attribute.expression === undefined ? attribute.text : constants.evaluate(attribute.expression);
  if (typeof value === "string") {
    constants.budget.spend(value.length);
    if (colorPattern.test(value)) return { ...base, background: value };
  }
  // A design token such as "surface-secondary" follows the theme, the nearest a file can come to a gradient too.
  return base;
}

/**
 * The values an answer declares beside its text: `{@body const [x,setX]=DIL.useState("solid")}` and
 * `{@body const y=x==="solid"?1:2}`. A state holds its initial value, which is what the page first shows.
 */
class Constants {
  private readonly values = new Map<string, { value: TemplateValue; state: boolean }>();
  /** Set once a lookup reads a value that a control on the page could change. */
  usedState = false;

  constructor(readonly budget: Budget) {}

  readonly lookup = (name: string): TemplateValue | undefined => {
    const found = this.values.get(name);
    if (found?.state) this.usedState = true;
    return found?.value;
  };

  evaluate(source: string): TemplateValue {
    return parseTemplateExpression(source)(this);
  }

  declare(source: string): void {
    const state = /^@body\s+const\s*\[\s*([\w$]+)\s*,\s*[\w$]+\s*\]\s*=\s*DIL\.useState\(([\s\S]*)\)$/u.exec(source);
    const plain = /^@body\s+const\s+([\w$]+)\s*=([\s\S]*)$/u.exec(source);
    const [, name, expression] = state ?? plain ?? [];
    if (!name) return;
    try {
      this.usedState = false;
      const value = this.evaluate(expression);
      this.values.set(name, { value, state: state !== null || this.usedState });
    } catch {
      // Left undeclared, so only a drawing that needs it is refused.
      this.values.delete(name);
    }
  }
}

function lastHeading(text: string): string | undefined {
  const line = text.match(/^#{1,6}[ \t]+\S.*$/gmu)?.at(-1);
  // Shortened here, where it is read once, rather than for each drawing below it.
  return line === undefined ? undefined : plainText(line.replace(/^#+/u, "").replace(/[*_`\\[\]]/gu, ""));
}

/** Stands for an image in the comparable text, so a drawing never moves across one. */
const imageMark = "\ufffc";

/**
 * Text reduced to its letters and digits, with where each came from.
 *
 * The rendition escapes and lays out the same words differently, so only the words are compared.
 * Sentinel spans are skipped, because the markup has tags there.
 */
function comparable(source: string): { text: string; offsets: number[] } {
  let text = "";
  const offsets: number[] = [];
  for (const { 0: found, index } of source.matchAll(/\ue200[^\ue200\ue201]*\ue201|[\p{L}\p{N}]+/gu)) {
    const kept = !found.startsWith("\ue200") ? found : found.startsWith("\ue200image_group") ? imageMark : "";
    text += kept;
    for (let unit = 0; unit < kept.length; unit += 1) offsets.push(index + unit);
  }
  return { text, offsets };
}

/** Length of surrounding text compared: the longer is surer, half of it survives more. */
const longAnchor = 48;
const shortAnchor = longAnchor / 2;
/** How much the rendition may add between the two sides, such as "Current selection unavailable". */
const maxGap = 120;
/** Characters no comparable text holds, so the start and end of an answer are anchors like any other. */
const [startPad, endPad] = [0x2500, 0x2600].map((first) =>
  String.fromCharCode(...Array.from({ length: longAnchor }, (_, index) => first + index)),
);

/**
 * Finds places in the rendition from the words on both sides of the same places in the markup.
 *
 * Both sides must occur exactly once in each text, in order, and close together. Anything less is a
 * guess, and gives undefined.
 */
function placer(
  positions: readonly number[],
  markupText: string,
  rendition: string,
): (position: number) => number | undefined {
  const markup = startPad + markupText + endPad;
  const words = comparable(rendition);
  const page = startPad + words.text + endPad;
  const breaks = paragraphBreaks(rendition);
  const anchor = (position: number, from: number, to: number): string =>
    markup.slice(longAnchor + position + from, longAnchor + position + to);
  const wanted = new Set(
    positions.flatMap((position) => [
      anchor(position, -shortAnchor, shortAnchor),
      ...[longAnchor, shortAnchor].flatMap((length) => [anchor(position, -length, 0), anchor(position, 0, length)]),
    ]),
  );
  const [inMarkup, inPage] = [markup, page].map((text) => singleOccurrences(text, wanted));
  const find = (words: string): number | undefined => (inMarkup.has(words) ? inPage.get(words) : undefined);
  /** The break nearest the following words, else the first one after the preceding words' own block. */
  const breakBetween = (from: number, to: number): number | undefined => {
    const previous = from === longAnchor ? 0 : words.offsets[from - longAnchor - 1] + 1;
    const next = words.offsets[to - longAnchor] ?? rendition.length;
    return breaks.findLast((at) => at >= previous && at <= next) ?? breaks.find((at) => at >= previous);
  };
  return (position) => {
    const joined = find(anchor(position, -shortAnchor, shortAnchor));
    if (joined !== undefined) return breakBetween(joined + shortAnchor, joined + shortAnchor);
    for (const length of [longAnchor, shortAnchor]) {
      const [before, after] = [find(anchor(position, -length, 0)), find(anchor(position, 0, length))];
      if (before === undefined || after === undefined) continue;
      const gap = page.slice(before + length, after);
      if (after < before + length || gap.length > maxGap || gap.includes(imageMark)) continue;
      return breakBetween(before + length, after);
    }
    return undefined;
  };
}

/** Where each wanted anchor occurs in `text`, leaving out one that occurs twice. */
function singleOccurrences(text: string, wanted: ReadonlySet<string>): Map<string, number> {
  const found = new Map<string, number>();
  const repeated = new Set<string>();
  for (const length of [longAnchor, shortAnchor]) {
    for (let at = 0; at + length <= text.length; at += 1) {
      const words = text.slice(at, at + length);
      if (!wanted.has(words)) continue;
      if (found.has(words)) repeated.add(words);
      found.set(words, at);
    }
  }
  for (const words of repeated) found.delete(words);
  return found;
}

/**
 * Every offset where a paragraph can be added without changing a block already there: the start of a
 * block after a blank line, and the end. Never inside code, or between the items of one list, which an
 * indented line may continue.
 */
function paragraphBreaks(rendition: string): number[] {
  // Spans are resolved, and what is left of broken ones removed, whole whatever they hold: none may be split.
  const hidden = (span: string): string => "x".repeat(span.length);
  const text = rendition
    .replace(/\ue200[^\ue200\ue201\ue203-\ue206]*\ue201/gu, hidden)
    .replace(/[\ue200-\ue206][^\ue201]*(?:\ue201|$)|<FileCite\b[^<>]*\/>/gu, hidden);
  const breaks: number[] = [];
  let afterBlank = true;
  let inList = false;
  for (let at = 0; at < text.length;) {
    const newline = text.indexOf("\n", at);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(at, lineEnd);
    const isBlank = line.trim() === "";
    if (!isBlank) {
      const isItem = /^ {0,3}(?:[-*+]|\d{1,9}[.)])\s/u.test(line);
      if (afterBlank && !/^(?: {2}|\t)/u.test(line) && !(inList && isItem)) {
        breaks.push(at);
        inList = false;
      }
      inList ||= isItem;
    }
    afterBlank = isBlank;
    at = (fenceEnd(text, at) ?? lineEnd) + 1;
  }
  return [...breaks, rendition.length];
}
