import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { formatImages, formatSources, lacksGenUiRendition, resolveCitations } from "@/services/chatgpt/citations.ts";
import type { ChatGptContentReference, ChatGptMessageEnvelope } from "@/services/chatgpt/delta.ts";
import { applyStream, selectAnswer } from "@/services/chatgpt/delta.ts";

const fixture = readFileSync(join(import.meta.dir, "../fixtures/chatgpt-search.sse"), "utf8");

function envelope(text: string, references: ChatGptContentReference[]): ChatGptMessageEnvelope {
  return { message: { content: { parts: [text] }, metadata: { content_references: references } } };
}

/** A citation span as the model embeds it: an opener, a kind, separated fields, a closer. */
function span(kind: string, ...fields: string[]): string {
  return `\ue200${kind}${fields.map((field) => `\ue202${field}`).join("")}\ue201`;
}

describe("ChatGPT citation rendering", () => {
  test("renders the recorded turn", () => {
    const rendered = resolveCitations(selectAnswer(applyStream(fixture)));

    expect(rendered.answer).toBe(
      [
        "The current **stable Deno release is `v2.9.5`**, released on **August 6, 2026**. GitHub marks it as the **Latest** release. [1]",
        "",
        "You can verify your installed version with:",
        "",
        "```bash",
        "deno --version",
        "```",
        "",
        "Upgrade to the latest stable version with:",
        "",
        "```bash",
        "deno upgrade",
        "```",
        "",
        "[Deno releases on GitHub](https://github.com/denoland/deno/releases)",
      ].join("\n"),
    );
    expect(rendered.citations).toEqual([
      {
        number: 1,
        title: "Releases · denoland/deno · GitHub",
        url: "https://github.com/denoland/deno/releases?after=v1.11.1",
        attribution: "GitHub",
      },
    ]);
  });

  test("leaves no private-use control character in a rendered answer", () => {
    const rendered = resolveCitations(selectAnswer(applyStream(fixture)));

    expect(rendered.answer).not.toMatch(/[\ue200-\ue206]/u);
  });

  /** Measured on the capture: a footnote reference spanned 364..365 of a 364-character answer. */
  test("clamps a reference reaching past the end of the text", () => {
    const stripped = resolveCitations(
      envelope("abc", [{ type: "sources_footnote", start_idx: 3, end_idx: 4, matched_text: " " }]),
    );
    const numbered = resolveCitations(
      envelope("abc", [{ type: "grouped_webpages", start_idx: 1, end_idx: 99, items: [{ url: "https://a.test/" }] }]),
    );

    expect(stripped.answer).toBe("abc");
    expect(numbered.answer).toBe("a[1]");
  });

  test("strips a marker kind and a reference the stream left provisional", () => {
    const rendered = resolveCitations(
      envelope("HELLOworld", [
        { type: "grouped_webpages", invalid: true, start_idx: 0, end_idx: 5, items: [{ url: "https://a.test/" }] },
      ]),
    );

    expect(rendered.answer).toBe("world");
    expect(rendered.citations).toEqual([]);
  });

  test("renders a reference carrying no items as an inline link", () => {
    const link = span("url", "Deno releases", "https://example.test/page");
    const rendered = resolveCitations(
      envelope(`see ${link}`, [{ type: "url", matched_text: link, start_idx: 4, end_idx: 4 + link.length, items: [] }]),
    );

    expect(rendered.answer).toBe("see [Deno releases](https://example.test/page)");
    expect(rendered.citations).toEqual([]);
  });

  test("numbers every source a grouped reference carries", () => {
    const rendered = resolveCitations(
      envelope("claim.", [
        {
          type: "grouped_webpages",
          start_idx: 6,
          end_idx: 6,
          items: [
            { url: "https://a.test/", title: "A", attribution: "A Co" },
            { url: "https://b.test/", title: "B", attribution: "B Co" },
          ],
        },
      ]),
    );

    expect(rendered.answer).toBe("claim.[1][2]");
    expect(rendered.citations.map((citation) => citation.number)).toEqual([1, 2]);
  });

  test("gives one number to a page cited twice", () => {
    const rendered = resolveCitations(
      envelope("first. second.", [
        { type: "grouped_webpages", start_idx: 6, end_idx: 6, items: [{ url: "https://a.test/", title: "A" }] },
        { type: "grouped_webpages", start_idx: 14, end_idx: 14, items: [{ url: "https://a.test/", title: "A" }] },
      ]),
    );

    expect(rendered.answer).toBe("first.[1] second.[1]");
    expect(rendered.citations).toHaveLength(1);
  });

  /** Replacing an earlier span first would invalidate every later offset. */
  test("splices later references before earlier ones", () => {
    const rendered = resolveCitations(
      envelope("0123456789", [
        { type: "grouped_webpages", start_idx: 2, end_idx: 4, items: [{ url: "https://a.test/" }] },
        { type: "grouped_webpages", start_idx: 6, end_idx: 8, items: [{ url: "https://b.test/" }] },
      ]),
    );

    expect(rendered.answer).toBe("01[1]45[2]89");
  });

  test("removes the citation of an uploaded file the model writes as text", () => {
    const recorded = '$7,340 — [08:43]. <FileCite ref="turn1file0" line_range_start={524} line_range_end={524}/>\n\n';
    expect(resolveCitations(envelope(recorded, [])).answer).toBe("$7,340 — [08:43].");
    expect(resolveCitations(envelope('a <FileCite ref="turn0file1"/> b\n`<FileCite>` stays', [])).answer).toBe(
      "a b\n`<FileCite>` stays",
    );
  });

  test("removes a span no reference described", () => {
    const rendered = resolveCitations(envelope(`a${span("cite", "turn1search2")}b`, []));

    expect(rendered.answer).toBe("ab");
  });

  test("drops the attribution parameter ChatGPT appends to a cited URL", () => {
    const rendered = resolveCitations(
      envelope("claim.", [
        {
          type: "grouped_webpages",
          start_idx: 6,
          end_idx: 6,
          items: [{ url: "https://example.test/page?utm_source=chatgpt.com", title: "Page" }],
        },
      ]),
    );

    expect(rendered.citations[0].url).toBe("https://example.test/page");
  });

  /** Measured December 12, 2026: a code-block widget's indices sat 223-266 characters past its fence. */
  test("keeps a code-block widget in the text, whatever its indices say", () => {
    const text = "Use this:\n\n```html\n<b>x</b>\n```\n\nThen continue with the rest.";
    const fence = "```html\n<b>x</b>\n```";
    const rendered = resolveCitations(
      envelope(text, [
        { type: "client_defined_widget", matched_text: fence, start_idx: 40, end_idx: 40 + fence.length },
      ]),
    );

    expect(rendered.answer).toBe(text);
  });

  test("moves a misplaced sentinel reference to the span it names", () => {
    const link = span("url", "Docs", "https://a.test/");
    const text = `read ${link} first`;
    const rendered = resolveCitations(
      envelope(text, [{ type: "url", matched_text: link, start_idx: 0, end_idx: link.length, items: [] }]),
    );

    expect(rendered.answer).toBe("read [Docs](https://a.test/) first");
  });

  test("leaves the text alone when a reference names prose that is not at its indices", () => {
    const rendered = resolveCitations(
      envelope("keep every word here", [{ type: "hidden", matched_text: "missing", start_idx: 5, end_idx: 10 }]),
    );

    expect(rendered.answer).toBe("keep every word here");
  });

  test("still marks a citation whose span cannot be found, removing nothing", () => {
    const rendered = resolveCitations(
      envelope("claim stays", [
        {
          type: "grouped_webpages",
          matched_text: "elsewhere",
          start_idx: 5,
          end_idx: 11,
          items: [{ url: "https://a.test/" }],
        },
      ]),
    );

    expect(rendered.answer).toBe("claim[1] stays");
  });

  test("returns an empty answer for a turn that produced no message", () => {
    expect(resolveCitations(undefined)).toEqual({ answer: "", citations: [], images: [] });
  });

  test("formats a sources block, and nothing when nothing was cited", () => {
    expect(formatSources([])).toBe("");
    expect(
      formatSources([
        { number: 1, title: "Releases", url: "https://a.test/", attribution: "GitHub", published: "2026-08-06" },
      ]),
    ).toBe("Sources:\n[1] GitHub — Releases (2026-08-06)\n    https://a.test/");
  });

  test("formats an images block with where each was saved, and nothing when none was shown", () => {
    expect(formatImages([])).toBe("");
    expect(
      formatImages([
        { url: "https://images.test/1", title: "One", page: "https://a.test/", width: 4, height: 3, path: "out/1.jpg" },
        { url: "https://images.test/2", query: "two", error: "out/2.jpg already exists." },
      ]),
    ).toBe(
      [
        "Images:",
        "[1] One (4×3)",
        "    https://images.test/1",
        "    from https://a.test/",
        "    saved to out/1.jpg",
        "[2] two",
        "    https://images.test/2",
        "    not saved: out/2.jpg already exists.",
      ].join("\n"),
    );
  });
});

/** The generative-UI answer measured December 12, 2026, reduced to one of each span kind. */
function genUiEnvelope(fallbackMarkdown: string): ChatGptMessageEnvelope {
  return {
    message: {
      id: "m1",
      content: { parts: ['<Cite ref="turn5search1"/> <AsyncImage query="cat" aspectRatio="4:3"/>'] },
      metadata: {
        search_result_groups: [
          {
            domain: "a.test",
            entries: [
              {
                url: "https://a.test/post?utm_source=chatgpt.com",
                title: "Post",
                attribution: "A",
                ref_id: { turn_index: 5, ref_type: "search", ref_index: 1 },
              },
              { url: "https://b.test/", title: "B", ref_id: { turn_index: 5, ref_type: "search", ref_index: 2 } },
            ],
          },
        ],
        model_dil_v2: {
          fallbackMarkdown,
          appData: {
            opGenui: {
              componentResults: {
                one: {
                  status: "resolved",
                  componentName: "AsyncImage",
                  state: {
                    images: [
                      {
                        url: "https://a.test/cats?utm_source=chatgpt.com",
                        content_url: "https://images.openai.com/static-rsc-4/abc?purpose=fullsize",
                        title: "A cat",
                        image_search_query: "cat",
                        content_size: { width: 800, height: 600 },
                      },
                    ],
                  },
                },
                two: { status: "pending", componentName: "AsyncImage", state: { images: [] } },
              },
            },
          },
        },
      },
    },
  };
}

describe("ChatGPT generative-UI answers", () => {
  test("renders the Markdown rendition instead of the component markup", () => {
    const rendered = resolveCitations(
      genUiEnvelope(
        [
          `Claim.${span("cite", "turn5search1")} Both.${span("cite", "turn5search1", "turn5search2")}`,
          span("image_group", '{"query":["cat"],"aspect_ratio":"4:3","layout":"carousel","num_per_query":1}'),
          `See ${span("url", "Docs", "https://docs.test/?utm_source=chatgpt.com")}.${span("entity", "x")}`,
          `Unknown.${span("cite", "turn9search9")}`,
        ].join("\n"),
      ),
    );

    expect(rendered.answer).toBe(
      [
        "Claim.[1] Both.[1][2]",
        "![A cat](https://images.openai.com/static-rsc-4/abc?purpose=fullsize)",
        "See [Docs](https://docs.test/).",
        "Unknown.",
      ].join("\n"),
    );
    expect(rendered.citations).toEqual([
      { number: 1, title: "Post", url: "https://a.test/post", attribution: "A", published: undefined },
      { number: 2, title: "B", url: "https://b.test/", attribution: undefined, published: undefined },
    ]);
    expect(rendered.images).toEqual([
      {
        url: "https://images.openai.com/static-rsc-4/abc?purpose=fullsize",
        title: "A cat",
        page: "https://a.test/cats",
        width: 800,
        height: 600,
        query: "cat",
      },
    ]);
  });

  test("finds images by reference, sources by Cite component, and shows entity names", () => {
    // Measured December 13, 2026: `image_refs` instead of a query, and `search_result_groups` with a
    // `turn_index` (0) that does not match the one the spans name (743795).
    const message: ChatGptMessageEnvelope = {
      message: {
        id: "m2",
        content: { parts: ['<AsyncImage ref="turn7image0"/>'] },
        metadata: {
          search_result_groups: [
            { entries: [{ url: "https://wrong.test/", ref_id: { turn_index: 0, ref_type: "search", ref_index: 0 } }] },
          ],
          model_dil_v2: {
            fallbackMarkdown: [
              `## ${span("entity", '["point_of_interest","Eiffel Tower",null,{"location":"Paris"}]')}`,
              span("image_group", '{"image_refs":["turn7image0"],"aspect_ratio":"4:3"}'),
              `Built in 1889.${span("cite", "turn7search0")}`,
            ].join("\n"),
            appData: {
              opGenui: {
                componentResults: {
                  image: {
                    status: "resolved",
                    componentName: "AsyncImage",
                    state: {
                      images: [
                        {
                          url: "https://tower.test/history",
                          content_url: "https://images.openai.com/static-rsc-4/tower?purpose=fullsize",
                          title: "The tower",
                          refs: [{ turn_index: 7, ref_type: "image", ref_index: 0 }],
                          content_size: { width: 1200, height: 900 },
                        },
                      ],
                    },
                  },
                  cite: {
                    status: "resolved",
                    componentName: "Cite",
                    state: {
                      items: [
                        {
                          url: "https://tower.test/history?utm_source=chatgpt.com",
                          ref_id: "turn7search0",
                          title: "History",
                          source_label: "La tour Eiffel",
                          pub_timestamp: 1509321631,
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const rendered = resolveCitations(message);

    expect(rendered.answer).toBe(
      [
        "## Eiffel Tower",
        "![The tower](https://images.openai.com/static-rsc-4/tower?purpose=fullsize)",
        "Built in 1889.[1]",
      ].join("\n"),
    );
    expect(rendered.citations).toEqual([
      {
        number: 1,
        title: "History",
        url: "https://tower.test/history",
        attribution: "La tour Eiffel",
        published: "2017-10-30",
      },
    ]);
    expect(rendered.images.map((image) => [image.title, image.page, image.width, image.height])).toEqual([
      ["The tower", "https://tower.test/history", 1200, 900],
    ]);
  });

  test("drops an image group whose search did not resolve", () => {
    const rendered = resolveCitations(genUiEnvelope(`a\n${span("image_group", '{"query":"dog"}')}\nb`));

    expect(rendered.answer).toBe("a\n\nb");
    expect(rendered.images).toEqual([]);
  });

  test("tells markup that arrived without its rendition from a plain or rendered answer", () => {
    expect(lacksGenUiRendition(envelope('<Cite ref="turn1search0"/>', []))).toBe(true);
    expect(lacksGenUiRendition(envelope("plain answer", []))).toBe(false);
    expect(lacksGenUiRendition(genUiEnvelope("rendered"))).toBe(false);
    expect(lacksGenUiRendition(undefined)).toBe(false);
  });
});
