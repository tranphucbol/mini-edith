import { describe, expect, test } from "bun:test";
import { formatImages, lacksGenUiRendition, resolveCitations } from "@/services/chatgpt/citations.ts";
import { hasLostParts, lostParts, type LostPlace } from "@/services/chatgpt/drawings.ts";

/** Made up, copying only the shape ChatGPT was measured storing: a drawing's template inside a card. */
const drawing = `<svg width="100%" viewBox="0 0 200 100" role="img" aria-label="Demo">
<defs><linearGradient id="frame" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#345"/><stop offset="1" stopColor="#222"/></linearGradient></defs>
<rect x="4" y="4" width="192" height="92" rx={8} fill="url(#frame)"/>
{#each ["#e76f67","#d8ad5b"] as c,i}<circle cx={14+i*10} cy="12" r="3" fill={c}/>{/each}
{#each [0,1,2] as i}<g>
<text x="20" y={40+i*12} fontSize="8" fill={i%2===0?"currentColor":"#999"}>item_{i+1}</text>
{#if i===1}<path d={\`M\${20+i} 60V70\`} stroke="#555"/>{:else}<text x="90" y={40+i*12}>{(i+1)*250}</text>{/if}
</g>{/each}
</svg>`;

const markup = `## First things

The opening paragraph explains what the picture below is meant to show.

<card><column>
${drawing}
<row><box size="12px" background="#345"/><text>The frame around everything</text></row>
<caption>An illustration that was made up for this test.</caption>
</column></card>

## Second things

{@body const [mode,setMode]=DIL.useState("dark")}
{@body const shown=mode==="dark"?"#111":"#eee"}
Here the reader may choose between two modes and look at the outcome of it.

<card><radio-group value={mode} onChange={setMode}><radio value="dark"/></radio-group>
<text>The outcome of the chosen mode is drawn right here</text>
<svg viewBox="0 0 10 10" width="50"><rect width="10" height="10" fill={shown}/></svg>
<caption>Nothing outside this paragraph changes when the mode does.</caption></card>
`;

const rendition = `## First things

The opening paragraph explains what the picture below is meant to show.

The frame around everything

An illustration that was made up for this test\\.

## Second things

Here the reader may choose between two modes and look at the outcome of it.

- [ ]  \\(Current selection unavailable.)

The outcome of the chosen mode is drawn right here

Nothing outside this paragraph changes when the mode does.`;

function answer(source: string, fallbackMarkdown: string): ReturnType<typeof resolveCitations> {
  return resolveCitations({
    message: { content: { parts: [source] }, metadata: { model_dil_v2: { fallbackMarkdown } } },
  });
}

/** Everything lost, wherever it belongs. */
function lost(source: string): Pick<LostPlace, "drawings" | "missing"> {
  const places = lostParts(source, "");
  return { drawings: places.flatMap((each) => each.drawings), missing: places.flatMap((each) => each.missing) };
}

function svgOf(source: string): string {
  const { drawings, missing } = lost(source);
  expect(missing).toEqual([]);
  expect(drawings).toHaveLength(1);
  return drawings[0].svg;
}

function missingFrom(source: string): string {
  const { drawings, missing } = lost(source);
  expect(drawings).toEqual([]);
  return missing.join(", ");
}

const svg = (content: string): string => `<svg viewBox="0 0 10 10">${content}</svg>`;

describe("ChatGPT answer drawings", () => {
  test("puts each drawing and marker at its place, in answer order", () => {
    const rendered = answer(markup, rendition);

    expect(rendered.answer).toBe(`## First things

The opening paragraph explains what the picture below is meant to show.

[drawing, image 1: First things]

[not shown here: colour swatches]

The frame around everything

An illustration that was made up for this test\\.

## Second things

Here the reader may choose between two modes and look at the outcome of it.

- [ ]  \\(Current selection unavailable.)

[not shown here: interactive controls]

The outcome of the chosen mode is drawn right here

[drawing, image 2: Second things (in its initial state)]

Nothing outside this paragraph changes when the mode does.`);
    expect(rendered.images.map(({ url, ...image }) => ({ ...image, url: url.slice(0, 26) }))).toEqual([
      { title: "First things", width: 720, height: 360, drawing: true, url: "data:image/svg+xml;base64," },
      {
        title: "Second things (in its initial state)",
        width: 50,
        height: 50,
        drawing: true,
        url: "data:image/svg+xml;base64,",
      },
    ]);
  });

  test("evaluates a drawing's template into a standalone file", () => {
    const file = svgOf(drawing);

    expect(file).toStartWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="720" height="360"');
    expect(file).toContain('<stop offset="0" stop-color="#345"/>');
    expect(file).toContain('fill="url(#frame)"');
    expect(file).toContain('<circle cx="24" cy="12" r="3" fill="#d8ad5b"/>');
    expect(file).toContain('<text x="20" y="52" font-size="8" fill="#999">item_2</text>');
    expect(file).toContain('<path d="M21 60V70" stroke="#555"/>');
    expect(file).toContain('<text x="90" y="64">750</text>');
    expect(file).toContain('color="#0d0d0d"');
    expect(file).not.toMatch(/[{}]|aria-|role=/u);
  });

  test("draws on the box around it, in that box's theme", () => {
    const file = svgOf(`<box background="#202125" theme="dark">${svg('<path d="M0 0" fill="currentColor"/>')}</box>`);

    expect(file).toContain('fill="#202125"');
    expect(file).toContain('color="#ffffff"');
  });

  test("leaves an answer without drawings byte for byte as it was", () => {
    const plain = "## Title\n\nSome *text*  \nwith `<svg>` and {braces} \\{#each}.\n\n```html\n<svg><rect/></svg>\n```";
    const source = `${plain}\n<Cite ref="turn1search0"/><card><text>More</text></card>`;

    expect(answer(source, `\n${plain}\n\nMore\n`)).toEqual({ answer: `${plain}\n\nMore`, citations: [], images: [] });
    expect(hasLostParts(plain)).toBe(false);
    expect(hasLostParts(markup)).toBe(true);
  });

  test("marks what is repeated, chosen, or controlled outside a drawing", () => {
    expect(missingFrom('{#each [{n:"a",v:1}] as item}<box background="#111"/>{/each}')).toBe(
      "a repeated or conditional part",
    );
    expect(missingFrom('<card><slider onChange={set}/><icon name="check"/></card>')).toBe(
      "interactive controls, icon check",
    );
    expect(missingFrom(`{#if open}${svg("<path/>")}{/if}`)).toBe("a repeated or conditional part, a drawing");
  });

  test("prints a drawing without its data URL", () => {
    const [image] = answer(markup, rendition).images;

    expect(formatImages([image])).toBe("Images:\n[1] First things (720×360)\n    SVG drawing; --images <dir> saves it");
    expect(formatImages([{ ...image, path: "out/image-1.svg" }])).toEndWith(
      "SVG drawing\n    saved to out/image-1.svg",
    );
  });
});

describe("ChatGPT answer drawings from a hostile answer", () => {
  test.each([
    ["a script", "<script>alert(1)</script>", "<script>"],
    ["foreignObject", "<foreignObject><body/></foreignObject>", "<foreignObject>"],
    ["a style sheet", "<style>@import 'https://example.com/a.css';</style>", "<style>"],
    ["an outside image", '<image href="https://example.com/a.png"/>', "<image>"],
    ["a use element", '<use href="https://example.com/a.svg#x"/>', "<use>"],
    ["an animation", '<animate attributeName="href" to="javascript:alert(1)"/>', "<animate>"],
    ["a link", '<a href="javascript:alert(1)"><text>x</text></a>', "<a>"],
    ["an href", '<path href="https://example.com/"/>', "attribute href"],
    ["an xlink:href", '<path xlink:href="https://example.com/"/>', "attribute xlink:href"],
    ["a style attribute", '<path style="fill:url(https://example.com/)"/>', "attribute style"],
    ["spread attributes", "<path {...props}/>", "attribute {}"],
    ["an outside url()", '<path fill="url(https://example.com/a.svg#x)"/>', "fill has a value"],
    ["an outside url() from an expression", '<path fill={"url(" + "//example.com/a#x)"}/>', "fill has a value"],
    ["an escaped url()", '<path fill="u\\72l(//example.com/a)"/>', "fill has a value"],
    ["a CSS function", "<path fill=\"image-set('a.png' 1x)\"/>", "fill has a value"],
    ["an escape in a value", '<path fill="u\\72l"/>', "fill has a value"],
    ["an unusual id", '<g id="a b"/>', "names a part in an unusual way"],
    ["a reference to nothing", '<path fill="url(#missing)"/>', "refers to a part that is not in it"],
    ["an unknown name", "<path d={window}/>", "depends on window"],
    ["__proto__ as a name", "<path d={__proto__}/>", "depends on __proto__"],
    ["constructor as a name", "<path d={constructor}/>", "depends on constructor"],
    ["property access", '<path d={"x".constructor}/>', "does not evaluate"],
    ["indexing by a name", '<path d={[1]["constructor"]}/>', "does not evaluate"],
    ["indexing by __proto__", '<path d={[1]["__proto__"]}/>', "does not evaluate"],
    ["indexing past the end", "<path d={[1][5]}/>", "does not evaluate"],
    ["indexing before the start", "<path d={[1][-1]}/>", "does not evaluate"],
    ["indexing between items", "<path d={[1][0.5]}/>", "does not evaluate"],
    ["an unknown escape", '<path d={"\\q"}/>', "does not evaluate"],
    ["an unknown entity", "<text>&evil;</text>", "character name"],
    ["a loop over a word", '{#each "abc" as c}<g/>{/each}', "not a list"],
    ["a call", "<path d={alert(1)}/>", "does not evaluate"],
    ["a function", "<path d={(()=>1)()}/>", "does not evaluate"],
    ["an assignment", "{#each [1] as i}<path d={i=2}/>{/each}", "does not evaluate"],
    ["an object", "<path d={{a:1}}/>", "does not evaluate"],
    ["division by zero", "<path d={1/0}/>", "does not evaluate"],
    ["raw HTML", "{@html '<script/>'}", "template block"],
    ["markup left open", "<g><path/>", "not well formed"],
  ])("refuses %s", (_name, content, reason) => {
    const missing = missingFrom(svg(content));

    expect(missing).toStartWith("a drawing (");
    expect(missing).toContain(reason);
  });

  test("drops event handlers and escapes text", () => {
    const file = svgOf(
      svg(
        '<rect onclick="alert(1)" onLoad={alert(1)} id="a" width="1"/>' +
          '<text>{"</text><script>alert(1)</script>"} &lt;b&gt; &amp;</text>',
      ),
    );

    expect(file).toContain('<rect id="a" width="1"/>');
    expect(file).toContain("<text>&lt;/text&gt;&lt;script&gt;alert(1)&lt;/script&gt; &lt;b&gt; &amp;</text>");
    expect(file).not.toMatch(/<script|onclick|onload/iu);
  });

  test("keeps an outside reference out of the page colour it draws on", () => {
    for (const background of [
      "url(https://evil.example/a.svg#x)",
      'red" onload="alert(1)',
      "rgb(1,\f2,3)",
      "surface-secondary",
    ]) {
      const attribute = `background='${background}'`;
      expect(svgOf(`<box ${attribute}>${svg("<path/>")}</box>`)).toContain('fill="#ffffff" stroke="none"/>');
    }
  });

  test("writes only characters XML and an attribute may hold", () => {
    const file = svgOf(svg('<text font-family={"\\"Inter\\""}>a&#1;b&#xffff;c</text>'));

    expect(file).toContain('<text font-family="&quot;Inter&quot;">abc</text>');
    expect(missingFrom(svg("<text>&#x110000;</text>"))).toBe("a drawing (it uses a character that does not exist)");
  });

  test("cleans and shortens the names and titles it prints", () => {
    const [titled] = lost(svg("<title>One&#xe200;two\n&#x202e;three</title>")).drawings;

    expect(titled.title).toBe("One two three");
    expect(lost(svg(`<title>${"t".repeat(500)}</title>`)).drawings[0].title).toHaveLength(120);
    expect(missingFrom(svg(`<path d={${"n".repeat(300)}}/>`))).toHaveLength(82);
    expect(missingFrom(svg(`<${"n".repeat(300)}/>`)).length).toBeLessThan(75);
    expect(missingFrom(svg(`<path ${"n".repeat(300)}="1"/>`)).length).toBeLessThan(75);
    expect(missingFrom(`<icon name="${"n".repeat(300)}"/>`)).toHaveLength(40);
    expect(missingFrom(Array.from({ length: 20 }, (_, index) => `<icon name="i${index}"/>`).join(""))).toEndWith(
      "icon i7, more",
    );
    // Not cut inside the emoji, which is several characters to a string.
    const family = "👨‍👩‍👧";
    expect(lost(svg(`<title>${"t".repeat(115)}${family}</title>`)).drawings[0].title).toBe("t".repeat(115));
    expect(lost(svg(`<title>${"t".repeat(112)}${family}!</title>`)).drawings[0].title).toEndWith(family);
    // Neither half of a sentinel span may come from a drawing and take the words between with it.
    const between = "The paragraph between the two drawings.";
    const half = (sentinel: string): string => svg(`<path d={"${sentinel}"+x.y}/>`);
    expect(answer(`${half("\ue200")}\n\n${between}\n\n${half("\ue201")}`, between).answer).toContain(between);
  });

  test.each([
    ["sides beyond any screen", 'viewBox="0 0 1e9 1"'],
    ["an endless height", 'viewBox="0 0 1e-320 1"'],
    ["a height of trillions", 'viewBox="0 0 0.000001 100000"'],
    ["a side that rounds to nothing", 'viewBox="0 0 10 10" width="0.2"'],
    ["negative sides", 'viewBox="0 0 -10 -10"'],
    ["a corner nowhere", 'viewBox="Infinity 0 10 10"'],
    ["five numbers for a view box", 'viewBox="0 0 10 10 10"'],
    ["no size at all", 'fill="none"'],
  ])("refuses %s", (_name, size) => {
    expect(missingFrom(`<svg ${size}><path/></svg>`)).toContain("no usable size");
  });
});

describe("the place of a ChatGPT answer's drawings", () => {
  const before = "The words before the picture are here.";
  const after = "The words after the picture are here.";
  const drawn = svg("<path/>");
  const shown = "[drawing, image 1: untitled]";
  const apart = "Also in this answer, at a place mini-edith could not determine:";

  test.each<[name: string, source: string, rendition: string, expected: string]>([
    [
      "after a table",
      `| Reads mail quickly | <icon name="check"/> Yes |\n|---|---|\n| Sends mail | <icon name="x"/> No |\n\n${after}`,
      `| Reads mail quickly |  Yes |\n|---|---|\n| Sends mail |  No |\n\n${after}`,
      `| Reads mail quickly |  Yes |\n|---|---|\n| Sends mail |  No |\n\n[not shown here: icon check, icon x]\n\n${after}`,
    ],
    [
      "after a table with repeated rows",
      `| Name of the thing | Value |\n|---|---|\n| First row of all | One |\n{#each a as r}| {r} |{/each}\n| Last row of all | Two |\n\n${after}`,
      `| Name of the thing | Value |\n|---|---|\n| First row of all | One |\n| Last row of all | Two |\n\n${after}`,
      `| Name of the thing | Value |\n|---|---|\n| First row of all | One |\n| Last row of all | Two |\n\n[not shown here: a repeated or conditional part]\n\n${after}`,
    ],
    [
      "after a list",
      `- The first item of the list ${drawn}\n\n- The second item of the list\n\n  and its own paragraph\n\n${after}`,
      `- The first item of the list \n\n- The second item of the list\n\n  and its own paragraph\n\n${after}`,
      `- The first item of the list \n\n- The second item of the list\n\n  and its own paragraph\n\n${shown}\n\n${after}`,
    ],
    [
      "after a line in bold",
      `Here **bold words <icon name="x"/> continue** to the end`,
      "Here **bold words continue** to the end",
      "Here **bold words continue** to the end\n\n[not shown here: icon x]",
    ],
    ["after a sentence", `${before} ${drawn} ${after}`, `${before} ${after}`, `${before} ${after}\n\n${shown}`],
    [
      "between paragraphs whose formulas hold a quote",
      `The transform gives $x_{a'}$ first.\n\n${drawn}\n\nThen $x_{b'}$ follows from it.`,
      "The transform gives $x_{a'}$ first.\n\nThen $x_{b'}$ follows from it.",
      `The transform gives $x_{a'}$ first.\n\n${shown}\n\nThen $x_{b'}$ follows from it.`,
    ],
    [
      "after prose that looks like a tag",
      `Use List<String> for these names.\n\n${drawn}\n\n${after}\n\n<icon name="x"/>`,
      `Use List<String> for these names.\n\n${after}`,
      `Use List<String> for these names.\n\n${shown}\n\n${after}\n\n[not shown here: icon x]`,
    ],
    [
      "after prose that looks like a block",
      `Use {#if x} in any of your pages.\n\n${drawn}\n\n${after}`,
      `Use {#if x} in any of your pages.\n\n${after}`,
      `Use {#if x} in any of your pages.\n\n${shown}\n\n${after}`,
    ],
    [
      "after prose that names the element and code that holds one",
      `The <svg> element draws all.\n\n\`\`\`<icon name="x"/>\`\`\` is code.\n\n${drawn}\n\n${after}`,
      `The <svg> element draws all.\n\n\`\`\`<icon name="x"/>\`\`\` is code.\n\n${after}`,
      `The <svg> element draws all.\n\n\`\`\`<icon name="x"/>\`\`\` is code.\n\n${shown}\n\n${after}`,
    ],
    [
      "outside a fence that holds a shorter one",
      `Look at this:\n\n\`\`\`\`md\n\`\`\`\n${before}\n\`\`\`\`\n\n${drawn}\n\n${after}`,
      `Look at this:\n\n\`\`\`\`md\n\`\`\`\n${before}\n\`\`\`\`\n\n${after}`,
      `Look at this:\n\n\`\`\`\`md\n\`\`\`\n${before}\n\`\`\`\`\n\n${shown}\n\n${after}`,
    ],
    [
      "after code that holds a blank line",
      `${before}\n\n${drawn}\n\n<text>go</text>\n\n~~~\n${after}\n\nmore\n~~~`,
      `${before}\n~~~\n\ngo\n\n${after}\n\nmore\n~~~`,
      `${before}\n~~~\n\ngo\n\n${after}\n\nmore\n~~~\n\n${shown}`,
    ],
    [
      "nowhere, when the words around it come twice in the markup",
      `${before}\n\n${drawn}\n\n${after}\n\nAgain.\n\n${before}\n\n${after}`,
      `${before}\n\n${after}`,
      `${before}\n\n${after}\n\n${apart}\n\n${shown}`,
    ],
    [
      "nowhere, when the words around it are too far apart",
      `${before}\n\n${drawn}\n\n${after}`,
      `${before}\n\n${"more ".repeat(31)}\n\n${after}`,
      `${before}\n\n${"more ".repeat(31)}\n\n${after}\n\n${apart}\n\n${shown}`,
    ],
    [
      "nowhere, when the words around it changed order",
      `${before}\n\n${drawn}\n\n${after}`,
      `${after}\n\n${before}`,
      `${after}\n\n${before}\n\n${apart}\n\n${shown}`,
    ],
    [
      "nowhere, when an image that the markup lacks lies between",
      `${before}\n\n${drawn}\n\n${after}`,
      `${before}\n\n\ue200image_group\ue2020\ue201\n\n${after}`,
      `${before}\n\n\n\n${after}\n\n${apart}\n\n${shown}`,
    ],
  ])("is %s", (_name, source, page, expected) => {
    expect(answer(source, page).answer).toBe(expected);
  });

  test("counts a stray closing tag, an empty element, a computed value, and a comment as nothing", () => {
    const inBlock = `{#if open}</b><icon name="x"/>{/if}`;
    expect(missingFrom(inBlock)).toBe("a repeated or conditional part");
    expect(svgOf(svg('<text>{/* } " */}{"a"}{/* " */}</text>'))).toContain("<text>a</text>");
    expect(
      answer(
        `<card><text>${before}</text><divider/><badge>{ratio>4?"Good":"Poor"}</badge>${drawn}<text>${after}</text></card>`,
        `${before}\n\n${after}`,
      ).answer,
    ).toBe(`${before}\n\n${shown}\n\n${after}`);
  });

  test.each([
    ["never closed", '<svg viewBox="0 0 10 10"><path/>'],
    ["between two backticks", `<text>5\` north</text>\n<box>${drawn}</box>\n<text>7\` east</text>`],
    ["in an attribute", `<box icon={${drawn}}>Words</box>`],
    ["in a declaration", `{@body const pic=${drawn}}<box>{pic}</box>`],
    ["after a fence that never closes", `> \`\`\`\n> x = 1\n\nAfter the quote.\n\n${drawn}`],
    ["with too long a tag", `<svg viewBox="0 0 1 1" aria-label="${"x".repeat(21_000)}"><path/></svg>`],
    ["with an attribute that is none", '<svg @click="x" viewBox="0 0 1 1"><path/></svg>'],
  ])("misses no drawing %s", (_name, source) => {
    // The prose shows one opening of its own, which must not stand in for the drawing.
    const prose = 'Write `<svg width="1">` first.';

    expect(lostParts(`${prose}\n\n${source}`, prose)).toEqual([{ drawings: [], missing: ["a drawing"] }]);
  });

  test.each([
    "Put an <svg> element or `<svg/>` there.",
    'Put `<svg width="1">` or <svg width="1"> there.',
    '```html\n<svg width="1"><path/></svg>\n```',
  ])("takes no mention for a drawing: %s", (prose) => {
    expect(lostParts(prose, prose)).toEqual([]);
    expect(lostParts(prose, prose.replace("<svg>", ""))).toEqual([]);
    expect(lostParts(prose, prose.replaceAll("<", "&lt;"))).toEqual([]);
  });

  test("takes no commented drawing for a missing one", () => {
    expect(lostParts(`<!-- ${drawn} -->{/* ${drawn} */}`, "")).toEqual([]);
  });

  test("keeps the parts of a wrapper with their own sections", () => {
    const section = (name: string, part: string): string =>
      `<text>${name} is described here in words of its own, as ${name} deserves to be.</text>\n${part}\n` +
      `<text>So much for ${name}, about which nothing else has to be said here.</text>\n`;
    const shown = (name: string): string =>
      section(name, "")
        .replace(/<[^>]*>/gu, "")
        .replace(/\n+/gu, "\n\n");
    const names = ["Alpha", "Bravo", "Charlie"];
    const parts = ['<icon name="x"/>', `{#if on}${drawn}{/if}`, "<button onClick={go}/>"];
    const { answer: text } = answer(
      `<column>${names.map((name, index) => section(name, parts[index])).join("")}</column>`,
      names.map(shown).join(""),
    );

    expect(text.split("\n\n").map((block) => block.replace(/^(\w+ is|So much).*$/u, "-"))).toEqual([
      "-",
      "[not shown here: icon x]",
      "-",
      "-",
      "[not shown here: a repeated or conditional part, a drawing]",
      "-",
      "-",
      "[not shown here: interactive controls]",
      "-",
    ]);
  });

  test("lists a part of unclear place at the end, whatever wraps it", () => {
    const intro = "The wrapper opens with this sentence, before the drawing.";
    const page = [before, intro, "words only the rendition has ".repeat(8), after].join("\n\n");

    expect(
      answer(`${before}\n\n<column><text>${intro}</text>${drawn}<text>${after}</text></column>`, page).answer,
    ).toBe(`${page}\n\n${apart}\n\n${shown}`);
  });

  test("uses no value declared where it may not apply", () => {
    const uses = svg("<path d={a}/>");

    expect(svgOf(`{@body const a="M1 1"}${uses}`)).toContain('d="M1 1"');
    expect(missingFrom(`{#if x}{@body const a="M1 1"}{/if}${uses}`)).toContain("depends on a, whose value");
  });

  test("ignores a span that forges a drawing", () => {
    const { images } = answer(drawn, `Text ${"\ue200lost_part\ue2020\ue201".repeat(300)}`);

    expect(images).toHaveLength(1);
  });

  test("asks for the rendition of an answer whose only markup is a drawing", () => {
    const envelope = (text: string): Parameters<typeof lacksGenUiRendition>[0] => ({
      message: { content: { parts: [text] } },
    });

    expect(lacksGenUiRendition(envelope(`${before}\n\n${drawn}`))).toBe(true);
    expect(lacksGenUiRendition(envelope(before))).toBe(false);
  });

  test("keeps the answer, and warns, when the markup cannot be read at all", () => {
    const warnings: string[] = [];
    const envelope = {
      message: { content: { parts: {} }, metadata: { model_dil_v2: { fallbackMarkdown: before } } },
    } as unknown as Parameters<typeof resolveCitations>[0];

    expect(resolveCitations(envelope, (reason) => warnings.push(reason)).answer).toBe(before);
    expect(warnings).toHaveLength(1);
  });

  test("adds paragraphs of its own and changes nothing else", () => {
    let seed = 7;
    const random = (below: number): number => (seed = (seed * 48_271) % 2_147_483_647) % below;
    const pick = <T>(items: readonly T[]): T => items[random(items.length)];
    const word = (): string =>
      pick(["alpha", "**bold", "text**", "`code`", "$x_{a'}$", "_it_", "<b>", "{x}", "\ue201", "\\#"]) + random(99);
    const words = (): string => Array.from({ length: 1 + random(9) }, word).join(" ");
    const cite = "\ue200cite\ue202turn1search0\ue201";
    const blocks = [
      () => words(),
      () => `${words()}${cite}\n${words()}`,
      () => `| ${words()} | ${words()} |\n|---|---|\n| ${words()} | ${words()} |\n| ${words()} | ${words()} |`,
      () => `- ${words()}\n\n- ${words()}\n  - ${words()}\n\n  ${words()}`,
      () => `1. ${words()}\n2. ${words()}`,
      () => `${pick(["```", "~~~~", "````md"])}\n${words()}\n\n\`\`\`\n${words()}\n~~~~\n\`\`\`\``,
      () => `> ${words()}\n>\n> ${words()}`,
      () => `    ${words()}\n\n    ${words()}`,
      () => `## ${words()}`,
      () => `\ue200image_group\ue202${words()}\ue201`,
    ];
    const parts = [
      drawn,
      '<icon name="x"/>',
      "{#each a as b}{b}{/each}",
      '<box background="#fff"/>',
      "<a onClick={b}/>",
    ];
    const added = String.raw`(?:\[(?:drawing, image|not shown here)[^\n]*\]|${apart})`;
    let placed = 0;
    for (let round = 0; round < 300; round += 1) {
      const written = Array.from({ length: 1 + random(7) }, () => pick(blocks)());
      const page = written.join(pick(["\n\n", "\n\n\n"]));
      let source = page;
      for (let count = 1 + random(4); count > 0; count -= 1) {
        const at = random(source.length + 1);
        source = source.slice(0, at) + pick(parts) + source.slice(at);
      }
      const shownAnswer = answer(source, page).answer;
      const without = shownAnswer
        .replace(new RegExp(String.raw`(?:\n\n${added})+$`, "u"), "")
        .replace(new RegExp(String.raw`(?<=^|\n\n)${added}\n\n`, "gu"), "");
      const plain = answer("", page).answer;
      expect(without).toBe(plain);
      for (const block of written) if (plain.includes(block)) expect(shownAnswer).toContain(block);
      if (shownAnswer !== without && !shownAnswer.includes(apart)) placed += 1;
    }
    expect(placed).toBeGreaterThan(50);
  });
});

describe("the limits on a ChatGPT answer's drawings", () => {
  const list = `[${Array.from({ length: 100 }, (_, index) => index).join(",")}]`;
  const loops = (depth: number, content: string): string =>
    Array.from({ length: depth }).reduce<string>((inner) => `{#each ${list} as i}${inner}{/each}`, content);
  const long = `{@body const l=[${"1,".repeat(1_900)}1]}`;
  /** 64,000 characters that no file may hold. */
  const dropped = `{@body const a="${"\x01".repeat(4_000)}"}{@body const b=a+a+a+a}{@body const c=b+b+b+b}`;
  const nested = (count: number): string => svg("<g>".repeat(count) + "</g>".repeat(count));
  const fill = (piece: string): string => piece.repeat(Math.floor(240_000 / piece.length));

  test.each([
    ["elements", svg(loops(6, "<path/>")), "too large"],
    ["steps", svg(loops(3, "")), "too much work"],
    ["evaluations", svg(loops(3, "{i+1}")), "too much work"],
    [
      "long names compared",
      `{@body const a="${"x".repeat(4_000)}"}${svg(loops(2, "{#if a===a}{/if}"))}`,
      "too much work",
    ],
    [
      "a string joined to itself",
      `{@body const a="${"x".repeat(4_000)}"}${svg(loops(2, "<g fill={a} fill='red'/>"))}`,
      "too much work",
    ],
    ["a string in a template", `{@body const a="${"x".repeat(4_000)}"}${svg(loops(2, "{`${a}`}"))}`, "too much work"],
    ["written text", svg(loops(2, `<text>${"x".repeat(5_000)}</text>`)), "too much work"],
    ["dropped characters", svg(`<text>${loops(2, "\x01".repeat(1_000))}</text>`), "too much work"],
    ["dropped characters of a value", `${dropped}${svg(`<text>${loops(2, "{c}")}</text>`)}`, "too much work"],
    ["dropped attributes", svg(loops(2, `<g ${"key ".repeat(100)}/>`)), "too much work"],
    ["the parts of a loop", `${long}${svg(`{#each l as i}${"a{/**/}".repeat(1_000)}{/each}`)}`, "too much work"],
    ["empty loops", `${long}${svg("{#each l as i}{#each l as j}{/each}{/each}")}`, "too much work"],
    ["long expressions", svg(loops(2, `{${"1+".repeat(1_000)}1}`)), "too much work"],
    ["loop depth", svg(loops(40, "<path/>")), "nested too deeply"],
    ["element depth", nested(50), "nested too deeply"],
    ["parentheses", svg(`<path d={${"(".repeat(500)}1${")".repeat(500)}}/>`), "does not evaluate"],
    ["the answer's length", svg("<path/>") + " ".repeat(300_000), "too long to search"],
  ])("bound %s", (_name, source, reason) => {
    expect(missingFrom(source)).toContain(reason);
  });

  test("are shared by all the drawings of one answer", () => {
    const large = svg(`<text>${"x".repeat(100_000)}</text>`);
    const { drawings, missing } = lost(`${large}${large}`);
    expect([drawings.length, missing.length]).toEqual([2, 0]);

    const work = lost(svg(loops(2, "{i+1}")).repeat(60));
    expect(work.drawings.length).toBeGreaterThan(5);
    expect(work.missing).toEqual(["a drawing (the answer takes too much work to draw)"]);

    const colored = lost(`${dropped}<box background={c}>${svg("<path/>").repeat(100)}</box>`);
    expect(colored.missing).toEqual(work.missing);

    const output = lost(svg(loops(2, "<linearGradient/>")).repeat(20));
    expect(output.drawings).toHaveLength(6);
    expect(output.missing).toEqual(["a drawing (the answer's drawings are too large)"]);

    const controls = lost("<a onClick={b}/>".repeat(250) + svg("<path/>"));
    expect(controls).toMatchObject({ drawings: [{}], missing: ["interactive controls"] });

    const many = lost(svg("<path/>").repeat(250));
    expect(many.drawings).toHaveLength(200);
    expect(many.missing).toEqual(["further drawings and parts"]);
  });

  // Each took between seconds and minutes before the work of one answer was bounded.
  test.each([
    ["a run of spaces", svg(`<text>${" ".repeat(240_000)}</text>`)],
    ["loops over spaces", svg(`{#each [${"1,".repeat(1_900)}1] as i}${" ".repeat(20_000)}{/each}`)],
    [
      "doubled strings",
      `{@body const a="${"x".repeat(4_000)}"}{@body const b=a+a}${svg(`{#each [${"1,".repeat(1_900)}1] as i}<g fill={b} fill="red"/>{/each}`)}`,
    ],
    ["compared strings", `{@body const a="${"x".repeat(4_000)}"}${fill(svg(loops(2, "{#if a+i===a}{/if}")))}`],
    ["comments never closed", `<icon/></a${fill("'><<!--")}`],
    ["backticks never paired", `<icon/>${fill("`\n")}`],
    ["tags closed in the wrong order", "<a>".repeat(40_000) + "</b>".repeat(30_000)],
    ["open tags before drawings", "<a>".repeat(33_000) + svg("<path/>").repeat(2_000)],
    ...[
      "{",
      "`",
      "<svg>",
      "<a ",
      "<!--",
      "{#each ",
      "<a>",
      '<a b="',
      "<a b={",
      "{#if x}<svg>",
      "\n```",
      "\t",
      "\ue200",
    ].map((piece) => [JSON.stringify(piece), `<svg>{#each </svg>${fill(piece)}`]),
  ])("keep reading %s under a second", (_name, source) => {
    const started = performance.now();
    answer(source, source.slice(0, 240_000));
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
