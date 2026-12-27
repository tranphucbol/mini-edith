import type { MarkupAttribute, MarkupToken } from "./markup.ts";
import {
  parseTemplateExpression,
  type Budget,
  type TemplateExpression,
  type TemplateScope,
  type TemplateValue,
} from "./template-expression.ts";

/**
 * Renders one drawing's `<svg>` template into a standalone SVG file.
 *
 * An answer's drawing is untrusted, so nothing is cleaned out of it: the output is written from scratch
 * out of the elements, attributes, and value shapes listed here. A drawing that needs anything else is
 * refused whole, by throwing the reason, because one drawn without a part would mislead. See
 * docs/decisions/024_chatgpt_answer_drawings.md.
 */

const maxNesting = 32;
const maxPixels = 100_000;
/** What `width="100%"` amounts to: about the width of an answer on the ChatGPT page. */
const answerWidth = 720;
/** The page's own font, which a file opened by itself would otherwise replace with a serif. */
const pageFont = "ui-sans-serif, -apple-system, system-ui, 'Segoe UI', Helvetica, Arial, sans-serif";

const elements = new Set(
  (
    "g defs linearGradient radialGradient stop clipPath marker " +
    "rect circle ellipse line polyline polygon path text tspan title desc"
  ).split(" "),
);
const textElements = new Set(["text", "tspan", "title", "desc"]);

/** Attribute names as SVG spells them, found by `attributeKey` from either spelling, `strokeWidth` or `stroke-width`. */
const attributes = new Map(
  (
    "x y x1 y1 x2 y2 cx cy r rx ry fx fy dx dy width height d points offset id transform rotate " +
    "fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-dasharray " +
    "stroke-dashoffset stroke-miterlimit opacity color stop-color stop-opacity clip-path clip-rule paint-order " +
    "font-size font-family font-weight font-style text-anchor text-decoration dominant-baseline alignment-baseline " +
    "letter-spacing word-spacing textLength lengthAdjust visibility display vector-effect preserveAspectRatio " +
    "gradientUnits gradientTransform spreadMethod clipPathUnits marker-start marker-mid marker-end markerWidth " +
    "markerHeight markerUnits refX refY orient viewBox"
  )
    .split(" ")
    .map((name) => [attributeKey(name), name]),
);

/** Attributes with no effect on what is drawn, left out rather than refused. */
const ignoredAttribute = /^(?:on[a-z]+|aria-?\w+|data-[\w-]+|role|key|tabindex|focusable|xmlns)$/iu;

const functions = new Set("rgb rgba hsl hsla translate scale rotate skewX skewY matrix".split(" "));
const valuePattern = /^[\w\s.,#%()+\-'"/]*$/u;
const idPattern = /^[A-Za-z_][\w.-]*$/u;
const referencePattern = /^url\(\s*(['"]?)#([A-Za-z_][\w.-]*)\1\s*\)$/u;

function attributeKey(name: string): string {
  return name.replaceAll("-", "").toLowerCase();
}

export type SvgNode =
  | { kind: "text"; value: string }
  | { kind: "value"; value: TemplateExpression }
  | { kind: "element"; name: string; attributes: MarkupAttribute[]; children: SvgNode[] }
  | { kind: "each"; list: TemplateExpression; item: string; index?: string; children: SvgNode[] }
  | { kind: "if"; condition: TemplateExpression; children: SvgNode[]; otherwise: SvgNode[] };

const eachPattern = /^#each\s+(\S(?:[\s\S]*?\S)??)\s+as\s+([A-Za-z_$][\w$]*)(?:\s*,\s*([A-Za-z_$][\w$]*))?$/u;

/** Builds the tree of one drawing from the tokens that follow its `<svg>` tag, up to its `</svg>`. */
export function parseSvg(tokens: readonly MarkupToken[]): SvgNode[] {
  const root: SvgNode[] = [];
  /** `target` receives children; `{:else}` swaps it. `closes` is the token text that ends the level. */
  const levels: { closes: string; target: SvgNode[]; otherwise?: SvgNode[] }[] = [{ closes: "</svg", target: root }];
  const open = (closes: string, target: SvgNode[], otherwise?: SvgNode[]): void => {
    if (levels.length >= maxNesting) throw new Error("it is nested too deeply");
    levels.push({ closes, target, otherwise });
  };
  const close = (closes: string): void => {
    if (levels.at(-1)?.closes !== closes) throw new Error("its markup is not well formed");
    levels.pop();
  };
  for (const token of tokens) {
    const level = levels.at(-1);
    if (!level) break;
    const { target } = level;
    if (token.kind === "comment") continue;
    if (token.kind === "text" || token.kind === "code") {
      const value = decodeEntities(token.value).replace(/\s+/gu, (run) => (run.includes("\n") ? " " : run));
      target.push({ kind: "text", value });
    } else if (token.kind === "close") close(`</${token.name}`);
    else if (token.kind === "open") {
      const children: SvgNode[] = [];
      target.push({ kind: "element", name: token.name, attributes: token.attributes, children });
      if (!token.selfClosing) open(`</${token.name}`, children);
    } else if (token.value.startsWith("#each")) {
      const [, list, item, index] = eachPattern.exec(token.value) ?? [];
      if (!list || !item) throw new Error("it repeats a part in a way mini-edith does not evaluate");
      const children: SvgNode[] = [];
      target.push({ kind: "each", list: parseTemplateExpression(list), item, index, children });
      open("/each", children);
    } else if (/^#if\s/u.test(token.value)) {
      const [children, otherwise]: SvgNode[][] = [[], []];
      const condition = parseTemplateExpression(token.value.slice(3));
      target.push({ kind: "if", condition, children, otherwise });
      open("/if", children, otherwise);
    } else if (token.value === ":else" && level.otherwise) {
      level.target = level.otherwise;
      level.otherwise = undefined;
    } else if (token.value === "/each" || token.value === "/if") close(token.value);
    else if (/^[#:/@]/u.test(token.value) && !token.value.startsWith("/*")) {
      throw new Error("it uses a template block mini-edith does not evaluate");
    } else if (!/^\/\*(?:(?!\*\/)[\s\S])*\*\/$/u.test(token.value)) {
      target.push({ kind: "value", value: parseTemplateExpression(token.value) });
    }
  }
  return root;
}

export interface DrawingSurface {
  /** The colour the page draws behind the drawing. */
  background: string;
  /** What `currentColor` means there. */
  color: string;
}

export interface RenderedDrawing {
  svg: string;
  width: number;
  height: number;
  /** The drawing's own `<title>`, when it has one. */
  title?: string;
}

export function renderSvg(
  root: { attributes: readonly MarkupAttribute[]; children: readonly SvgNode[] },
  scope: TemplateScope,
  surface: DrawingSurface,
): RenderedDrawing {
  return new SvgWriter(scope).render(root, surface);
}

class SvgWriter {
  private readonly parts: string[] = [];
  private readonly ids = new Set<string>();
  private readonly references = new Set<string>();
  private readonly expressions = new Map<string, TemplateExpression>();
  private title: string | undefined;
  private readonly budget: Budget;

  constructor(private readonly root: TemplateScope) {
    this.budget = root.budget;
  }

  render(
    root: { attributes: readonly MarkupAttribute[]; children: readonly SvgNode[] },
    surface: DrawingSurface,
  ): RenderedDrawing {
    // A class on the root sizes the drawing on the page; the size below replaces it.
    const given = this.attributes(
      root.attributes.filter((attribute) => !/^class(?:Name)?$/u.test(attribute.name)),
      this.root,
    );
    const [width, height] = [pixels(given.get("width")), pixels(given.get("height"))];
    const declared = given.get("viewBox") ?? (width && height ? `0 0 ${width} ${height}` : "");
    const box = declared
      .trim()
      .split(/[\s,]+/u)
      .map(Number);
    if (box.length !== 4 || box.some((side) => !(Math.abs(side) <= maxPixels)) || box[2] <= 0 || box[3] <= 0) {
      throw new Error("it states no usable size");
    }
    const ratio = box[3] / box[2];
    const shownWidth = width ?? (height ? height / ratio : answerWidth);
    const size = { width: Math.round(shownWidth), height: Math.round(height ?? shownWidth * ratio) };
    if (Object.values(size).some((side) => !(side >= 1 && side <= maxPixels))) {
      throw new Error("it states no usable size");
    }
    for (const name of ["width", "height", "viewBox"]) given.delete(name);
    this.write(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box.join(" ")}" width="${size.width}" height="${size.height}"`,
    );
    this.writeAttributes(new Map([["color", surface.color], ["font-family", pageFont], ...given]));
    this.write(">");
    // Wider than the view box, so a size rounded to whole pixels leaves no uncovered edge.
    const [x, y, boxWidth, boxHeight] = box;
    const area = `x="${x - boxWidth}" y="${y - boxHeight}" width="${boxWidth * 3}" height="${boxHeight * 3}"`;
    this.write(`<rect ${area} fill="${surface.background}" stroke="none"/>`);
    this.nodes(root.children, this.root, undefined);
    this.write("</svg>\n");
    for (const reference of this.references) {
      if (!this.ids.has(reference)) throw new Error("it refers to a part that is not in it");
    }
    return { svg: this.parts.join(""), ...size, ...(this.title ? { title: this.title } : {}) };
  }

  private write(part: string): void {
    this.budget.write(part.length);
    this.parts.push(part);
  }

  private nodes(nodes: readonly SvgNode[], scope: TemplateScope, parent: string | undefined): void {
    for (const node of nodes) this.node(node, scope, parent);
  }

  private node(node: SvgNode, scope: TemplateScope, parent: string | undefined): void {
    this.budget.spend(1);
    switch (node.kind) {
      case "text":
        return this.text(node.value, parent);
      case "value": {
        const value = node.value(scope);
        // As the page does: a false or empty value draws nothing.
        if (value === null || value === false) return;
        return this.text(scalar(value), parent);
      }
      case "element":
        return this.element(node, scope);
      case "if":
        return this.nodes(node.condition(scope) ? node.children : node.otherwise, scope, parent);
      case "each": {
        const list = node.list(scope);
        if (!Array.isArray(list)) throw new Error("it repeats a part over something that is not a list");
        for (const [index, item] of (list as readonly TemplateValue[]).entries()) {
          this.budget.spend(1);
          const inner: TemplateScope = {
            budget: this.budget,
            lookup: (name) => (name === node.item ? item : name === node.index ? index : scope.lookup(name)),
          };
          this.nodes(node.children, inner, parent);
        }
      }
    }
  }

  /** Text shows only inside a text element; anywhere else SVG draws nothing for it. */
  private text(value: string, parent: string | undefined): void {
    if (parent === undefined || !textElements.has(parent)) return;
    this.budget.spend(value.length);
    this.write(escapeXml(value));
  }

  private element(node: Extract<SvgNode, { kind: "element" }>, scope: TemplateScope): void {
    if (!elements.has(node.name)) throw new Error(`it contains a <${node.name.slice(0, 30)}> element`);
    this.write(`<${node.name}`);
    this.writeAttributes(this.attributes(node.attributes, scope));
    if (node.children.length === 0) return this.write("/>");
    this.write(">");
    const start = this.parts.length;
    this.nodes(node.children, scope, node.name);
    if (node.name === "title") this.title ??= decodeEntities(this.parts.slice(start).join("")).trim() || undefined;
    this.write(`</${node.name}>`);
  }

  private attributes(given: readonly MarkupAttribute[], scope: TemplateScope): Map<string, string> {
    const result = new Map<string, string>();
    for (const attribute of given) {
      this.budget.spend(1 + attribute.name.length + (attribute.text?.length ?? 0));
      if (ignoredAttribute.test(attribute.name)) continue;
      const name = attributes.get(attributeKey(attribute.name));
      if (!name) throw new Error(`it uses the attribute ${attribute.name.slice(0, 30)}`);
      const value =
        attribute.expression === undefined
          ? decodeEntities(attribute.text ?? "")
          : this.evaluate(attribute.expression, scope);
      if (value === null || value === false) continue;
      const text = scalar(value);
      this.budget.spend(text.length);
      result.set(name, this.checked(name, text.trim()));
    }
    return result;
  }

  private evaluate(source: string, scope: TemplateScope): TemplateValue {
    let expression = this.expressions.get(source);
    if (!expression) {
      expression = parseTemplateExpression(source);
      this.expressions.set(source, expression);
    }
    return expression(scope);
  }

  /** Refuses a value that could reach outside the file or that a page theme would have to resolve. */
  private checked(name: string, value: string): string {
    if (name === "id") {
      if (!idPattern.test(value)) throw new Error("it names a part in an unusual way");
      this.ids.add(value);
      return value;
    }
    const reference = referencePattern.exec(value)?.[2];
    if (reference !== undefined) {
      this.references.add(reference);
      return `url(#${reference})`;
    }
    const called = [...value.matchAll(/(?<![\w-])([\w-]+)\s*\(|\(/gu)].map((match) => match[1] ?? "");
    if (!valuePattern.test(value) || called.some((each) => !functions.has(each))) {
      throw new Error(`its ${name} has a value mini-edith does not draw`);
    }
    return value;
  }

  private writeAttributes(values: ReadonlyMap<string, string>): void {
    for (const [name, value] of values) this.write(` ${name}="${escapeXml(value)}"`);
  }
}

function scalar(value: TemplateValue): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  throw new Error("it shows a value that is neither text nor a number");
}

function pixels(value: string | undefined): number | undefined {
  const [, digits] = /^(\d+(?:\.\d+)?)(?:px)?$/u.exec(value ?? "") ?? [];
  return Number(digits) || undefined;
}

const entities: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

function decodeEntities(value: string): string {
  return value.replace(
    /&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]\w{1,30}));/giu,
    (_entity, decimal?: string, hex?: string, name: string = "") => {
      if (Object.hasOwn(entities, name)) return entities[name];
      if (decimal === undefined && hex === undefined) {
        throw new Error("it uses a character name mini-edith does not know");
      }
      const code = decimal === undefined ? Number.parseInt(hex ?? "", 16) : Number(decimal);
      if (code > 0x10ffff) throw new Error("it uses a character that does not exist");
      return String.fromCodePoint(code);
    },
  );
}

/** Escapes text for XML 1.0, dropping the characters no XML file may hold. */
function escapeXml(value: string): string {
  return value
    .replace(/[^\t\n\r\u{20}-\u{d7ff}\u{e000}-\u{fffd}\u{10000}-\u{10ffff}]/gu, "")
    .replace(/[&<>"]/gu, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char] ?? "&quot;");
}
