import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { corpus } from "./corpus/index.ts";
import { type MarkdownLookup, renderMarkdown } from "./render.tsx";

const origin = "https://resolay.example.test";

const lookup: MarkdownLookup = {
  origin,
  personName: (handle) => (handle === "ada" ? "Ada Admin" : undefined),
  taskLink: (identifier) =>
    createElement("a", { href: `/tasks/${identifier}` }, `${identifier} Title`),
};

const html = (markdown: string) =>
  renderToStaticMarkup(
    createElement("div", null, renderMarkdown(markdown, lookup)),
  );

const hostile = [
  "<script>alert(1)</script>",
  '<img src="https://tracker.example.test/p.gif" onerror="alert(1)">',
  "[x](javascript:alert(1))",
  "[x](JaVaScRiPt:alert(1))",
  "[x](java\tscript:alert(1))",
  "[x]( javascript:alert(1))",
  "[x](vbscript:msgbox(1))",
  "[x](data:text/html;base64,PHNjcmlwdD4=)",
  "<javascript:alert(1)>",
  "![x](javascript:alert(1))",
  "![x](data:image/png;base64,AAAA)",
  '[x](https://example.test/" onmouseover="alert(1))',
  "[ref]\n\n[ref]: javascript:alert(1)",
  '<a href="javascript:alert(1)">a</a>',
  '<svg onload="alert(1)"></svg>',
  '<iframe src="https://example.test"></iframe>',
  "<style>body{display:none}</style>",
];

const allowedTags = new Set([
  "a",
  "bdi",
  "blockquote",
  "br",
  "code",
  "del",
  "div",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "input",
  "label",
  "li",
  "ol",
  "p",
  "pre",
  "s",
  "span",
  "strong",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
  "ul",
]);

const tagsOf = (markup: string) =>
  [...markup.matchAll(/<([a-zA-Z][\w-]*)/g)].map((match) => match[1]);

describe("rendering", () => {
  test.each([...corpus, ...hostile.map((source) => [source, source] as const)])(
    "never emits raw HTML, a script URL, or an image: %s",
    (_, source) => {
      const markup = html(source);
      expect(
        tagsOf(markup).filter((tag) => !allowedTags.has(tag ?? "")),
      ).toEqual([]);
      expect(markup).not.toMatch(/<img/i);
      const tags = markup.match(/<[a-zA-Z][^>]*>/g) ?? [];
      expect(tags.filter((tag) => /\son\w+=/i.test(tag))).toEqual([]);
      expect(markup).not.toMatch(/href="\s*(javascript|vbscript|data):/i);
    },
  );

  test("an image renders as a link that shows its alt text", () => {
    expect(html("![A diagram](https://example.test/d.png)")).toBe(
      '<div><p dir="auto"><a href="https://example.test/d.png" target="_blank" rel="noopener noreferrer">A diagram</a></p></div>',
    );
  });

  test("a link opens in a new tab without an opener or a referrer", () => {
    expect(html("[docs](https://example.test/docs)")).toBe(
      '<div><p dir="auto"><a href="https://example.test/docs" target="_blank" rel="noopener noreferrer">docs</a></p></div>',
    );
  });

  test("a bare URL becomes a link", () => {
    expect(html("see https://example.test/x")).toContain(
      '<a href="https://example.test/x" target="_blank" rel="noopener noreferrer">https://example.test/x</a>',
    );
  });

  test("a script link renders as its text", () => {
    expect(html("[x](javascript:alert(1))")).toBe(
      '<div><p dir="auto">[x](javascript:alert(1))</p></div>',
    );
  });

  test("a mention of a known handle renders as the person's name", () => {
    expect(html("ask @ada")).toBe(
      '<div><p dir="auto">ask <bdi class="md-mention" title="@ada">Ada Admin</bdi></p></div>',
    );
  });

  test("a mention of an unknown handle renders as written", () => {
    expect(html("ask @nobody")).toBe(
      '<div><p dir="auto">ask <bdi dir="ltr">@nobody</bdi></p></div>',
    );
  });

  test.each([
    ["inline code", "`@ada`", '<p dir="auto"><code>@ada</code></p>'],
    ["a fenced block", "```\n@ada\n```", "<pre><code>@ada</code></pre>"],
    ["an indented block", "    @ada", "<pre><code>@ada</code></pre>"],
  ])("a handle in %s renders as written", (_name, markdown, rendered) => {
    expect(html(markdown)).toBe(`<div>${rendered}</div>`);
  });

  test("a link to a task URL of this instance renders as the task", () => {
    expect(html(`[see](${origin}/tasks/ENG-7) and [rel](/tasks/ENG-8)`)).toBe(
      '<div><p dir="auto"><bdi><a href="/tasks/ENG-7">ENG-7 Title</a></bdi> and <bdi><a href="/tasks/ENG-8">ENG-8 Title</a></bdi></p></div>',
    );
  });

  test("a task URL of another host stays an ordinary link", () => {
    expect(html("[ENG-7](https://other.example.test/tasks/ENG-7)")).toContain(
      'target="_blank"',
    );
  });

  test("raw HTML renders as text", () => {
    expect(html("<b>bold</b>")).toBe(
      '<div><p dir="auto">&lt;b&gt;bold&lt;/b&gt;</p></div>',
    );
  });

  test("a checklist renders disabled checkboxes", () => {
    expect(html("- [x] done\n- [ ] open")).toBe(
      '<div><ul><li data-checked="true"><label><input type="checkbox" disabled="" checked=""/></label><div><p dir="auto">done</p></div></li><li data-checked="false"><label><input type="checkbox" disabled=""/></label><div><p dir="auto">open</p></div></li></ul></div>',
    );
  });

  test("a table keeps its header and column alignment", () => {
    expect(html("| a | b |\n| :-: | --: |\n| 1 | 2 |")).toBe(
      '<div><table><thead><tr><th style="text-align:center">a</th><th style="text-align:right">b</th></tr></thead><tbody><tr><td style="text-align:center">1</td><td style="text-align:right">2</td></tr></tbody></table></div>',
    );
  });
});
