import type { Budget } from "./template-expression.ts";

/**
 * Splits the generative-UI markup of an answer into tags, brace blocks, code, and text.
 *
 * The markup is Markdown mixed with JSX-like tags and Svelte-like blocks (`{#each …}`, `{@body …}`),
 * measured December 26, 2026. Nothing is interpreted here: a tag keeps its attributes as written and a
 * brace block its source. See docs/decisions/024_chatgpt_answer_drawings.md.
 */

export interface MarkupAttribute {
  name: string;
  /** A quoted value, as written. */
  text?: string;
  /** The source of a `{…}` value. */
  expression?: string;
}

export type MarkupToken =
  | { kind: "text"; value: string }
  | { kind: "code"; value: string }
  | { kind: "brace"; value: string }
  | { kind: "comment"; value: string }
  | { kind: "open"; name: string; attributes: MarkupAttribute[]; selfClosing: boolean }
  | { kind: "close"; name: string };

/** Longest `{…}` block and longest tag read as one; anything longer stays text, which bounds rescanning. */
const maxBraceLength = 4_096;
const maxTagLength = 20_000;
const maxCodeSpanLength = 4_096;

const tagNamePattern = /[A-Za-z][\w.-]*/uy;
const attributeNamePattern = /[A-Za-z_:][\w:.-]*/uy;
const spacePattern = /\s*/uy;
/** A block, declaration, or comment. Outside a drawing any other brace is prose or a formula. */
const blockPattern = /\{(?:[#/:](?:each|if|else|await|then|catch|key|snippet)\b|@(?:body|const|html|render)\b|\/\*)/uy;
const fencePattern = /^[ \t>]*(`{3,}(?=[^`]*$)|~{3,})/u;

function matchAt(pattern: RegExp, source: string, at: number): string | undefined {
  pattern.lastIndex = at;
  return pattern.exec(source)?.[0];
}

/** The offset past the `}` closing the `{` at `start`, skipping braces inside quotes and comments. */
function braceEnd(source: string, start: number, budget: Budget): number | undefined {
  const limit = Math.min(source.length, start + maxBraceLength);
  let depth = 0;
  let quote = "";
  for (let at = start; at < limit; at += 1) {
    const char = source[at];
    // Counted because tags nested in braces are scanned again from each of their openings.
    budget.spend(1);
    if (quote) {
      if (char === "\\" && quote !== "*/") at += 1;
      else if (source.startsWith(quote, at)) quote = "";
    } else if (source.startsWith("/*", at)) quote = "*/";
    else if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "{") depth += 1;
    else if (char === "}" && --depth === 0) return at + 1;
  }
  return undefined;
}

function readTag(source: string, start: number, budget: Budget): { token: MarkupToken; end: number } | undefined {
  const closing = source[start + 1] === "/";
  const name = matchAt(tagNamePattern, source, start + (closing ? 2 : 1));
  if (!name) return undefined;
  let at = start + (closing ? 2 : 1) + name.length;
  const attributes: MarkupAttribute[] = [];
  while (at < source.length && at - start < maxTagLength) {
    at += matchAt(spacePattern, source, at)?.length ?? 0;
    if (source[at] === ">") {
      const token: MarkupToken = closing
        ? { kind: "close", name }
        : { kind: "open", name, attributes, selfClosing: false };
      return { token, end: at + 1 };
    }
    if (closing) return undefined;
    if (source.startsWith("/>", at)) {
      return { token: { kind: "open", name, attributes, selfClosing: true }, end: at + 2 };
    }
    if (source[at] === "{") {
      const end = braceEnd(source, at, budget);
      if (end === undefined) return undefined;
      attributes.push({ name: "{}", expression: source.slice(at + 1, end - 1) });
      at = end;
      continue;
    }
    const attribute = matchAt(attributeNamePattern, source, at);
    if (!attribute) return undefined;
    at += attribute.length;
    if (source[at] !== "=") {
      attributes.push({ name: attribute });
      continue;
    }
    at += 1;
    const opener = source[at];
    if (opener === "{") {
      const end = braceEnd(source, at, budget);
      if (end === undefined) return undefined;
      attributes.push({ name: attribute, expression: source.slice(at + 1, end - 1) });
      at = end;
    } else if (opener === '"' || opener === "'") {
      const end = source.slice(at + 1, at + 1 + maxTagLength).indexOf(opener);
      if (end === -1) return undefined;
      attributes.push({ name: attribute, text: source.slice(at + 1, at + 1 + end) });
      at += end + 2;
    } else {
      const bare = matchAt(/[^\s"'<>{}=`]+/uy, source, at);
      if (!bare) return undefined;
      attributes.push({ name: attribute, text: bare });
      at += bare.length;
    }
  }
  return undefined;
}

/** Finds the next `needle` from a position that only moves forward, reading the source once in all. */
function finder(source: string, needle: string): (from: number) => number {
  let found = -1;
  return (from) => {
    if (found < from) {
      const next = source.indexOf(needle, from);
      found = next === -1 ? Infinity : next;
    }
    return found;
  };
}

/** The end of the fenced code block opening on the line at `lineStart`, or undefined when none does. */
export function fenceEnd(source: string, lineStart: number): number | undefined {
  const newline = source.indexOf("\n", lineStart);
  const fence = fencePattern.exec(source.slice(lineStart, newline === -1 ? undefined : newline))?.[1];
  if (!fence) return undefined;
  for (let at = newline; at !== -1; at = source.indexOf("\n", at + 1)) {
    const next = source.indexOf("\n", at + 1);
    const line = source.slice(at + 1, next === -1 ? undefined : next).replace(/^[ \t>]+/u, "");
    if (line.startsWith(fence) && line.replaceAll(fence[0], "").trim() === "")
      return next === -1 ? source.length : next;
  }
  return source.length;
}

/** Throws once `budget` is spent. */
export function tokenizeMarkup(source: string, budget: Budget): MarkupToken[] {
  const tokens: MarkupToken[] = [];
  const nextCommentEnd = finder(source, "-->");
  const nextBlankLine = finder(source, "\n\n");
  let text = "";
  let insideSvg = false;
  const flush = (): void => {
    if (text) tokens.push({ kind: "text", value: text });
    text = "";
  };
  let at = 0;
  while (at < source.length) {
    const char = source[at];
    // Markdown's code and escapes do not exist inside a drawing, where a backtick is only a backtick.
    if (!insideSvg) {
      const fenced = at === 0 || source[at - 1] === "\n" ? fenceEnd(source, at) : undefined;
      if (fenced !== undefined) {
        flush();
        tokens.push({ kind: "code", value: source.slice(at, fenced) });
        at = fenced;
        continue;
      }
      if (char === "\\") {
        text += source.slice(at, at + 2);
        at += 2;
        continue;
      }
      if (char === "`") {
        const run = matchAt(/`+/uy, source, at) ?? char;
        const paragraph = source.slice(at, Math.min(nextBlankLine(at), at + maxCodeSpanLength));
        const close = paragraph.indexOf(run, run.length);
        const end = at + run.length + Math.max(0, close);
        flush();
        tokens.push({ kind: "code", value: source.slice(at, end) });
        at = end;
        continue;
      }
    }
    if (char === "{") {
      const block = insideSvg || matchAt(blockPattern, source, at) !== undefined;
      // `<badge>{ratio>4?"Good":"Poor"}</badge>` computes its text, which the rendition does not have.
      const computed = text === "" && ["open", "close"].includes(tokens.at(-1)?.kind ?? "");
      const end = block || computed ? braceEnd(source, at, budget) : undefined;
      const value = source.slice(at + 1, (end ?? at) - 1).trim();
      if (end !== undefined && (block || !/\n|<\w/u.test(value))) {
        flush();
        tokens.push({ kind: "brace", value });
        at = end;
        continue;
      }
    }
    if (char === "<") {
      if (source.startsWith("<!--", at)) {
        const end = nextCommentEnd(at + 2) + 3;
        if (end < Infinity) {
          flush();
          tokens.push({ kind: "comment", value: source.slice(at, end) });
          at = end;
          continue;
        }
      }
      const tag = readTag(source, at, budget);
      if (tag) {
        flush();
        tokens.push(tag.token);
        // One without an attribute is named in prose.
        if (tag.token.kind === "open" && tag.token.name === "svg") {
          insideSvg = !tag.token.selfClosing && tag.token.attributes.length > 0;
        }
        if (tag.token.kind === "close" && tag.token.name === "svg") insideSvg = false;
        at = tag.end;
        continue;
      }
    }
    text += char;
    at += 1;
  }
  flush();
  return tokens;
}
