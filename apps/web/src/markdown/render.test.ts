import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { corpus } from "./corpus/index.ts";
import { type MarkdownLookup, renderMarkdown } from "./render.tsx";

const origin = "https://resolay.example.test";

const visibleTeams = new Set(["ENG"]);

const lookup: MarkdownLookup = {
  origin,
  personName: (handle) => (handle === "ada" ? "Ada Admin" : undefined),
  taskLink: (identifier) =>
    createElement("a", { href: `/tasks/${identifier}` }, `${identifier} Title`),
  taskReference: (identifier, teamKey) =>
    visibleTeams.has(teamKey)
      ? createElement("a", { href: `/tasks/${identifier}` }, identifier)
      : null,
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

  test("a task URL of another host stays an ordinary link", () => {
    expect(html("[ENG-7](https://other.example.test/tasks/ENG-7)")).toContain(
      'target="_blank"',
    );
  });

  const opened = 'target="_blank" rel="noopener noreferrer"';

  test.each([
    [
      "![A diagram](https://example.test/d.png)",
      `<p dir="auto"><a href="https://example.test/d.png" ${opened}>A diagram</a></p>`,
    ],
    [
      "[docs](https://example.test/docs)",
      `<p dir="auto"><a href="https://example.test/docs" ${opened}>docs</a></p>`,
    ],
    [
      "see https://example.test/x",
      `<p dir="auto">see <a href="https://example.test/x" ${opened}>https://example.test/x</a></p>`,
    ],
    ["[x](javascript:alert(1))", '<p dir="auto">[x](javascript:alert(1))</p>'],
    [
      "ask @ada",
      '<p dir="auto">ask <bdi class="md-mention" title="@ada">Ada Admin</bdi></p>',
    ],
    ["ask @nobody", '<p dir="auto">ask <bdi dir="ltr">@nobody</bdi></p>'],
    ["`@ada`", '<p dir="auto"><code>@ada</code></p>'],
    ["```\n@ada\n```", "<pre><code>@ada</code></pre>"],
    ["    @ada", "<pre><code>@ada</code></pre>"],
    [
      `[see](${origin}/tasks/ENG-7) and [rel](/tasks/ENG-8)`,
      '<p dir="auto"><bdi><a href="/tasks/ENG-7">ENG-7 Title</a></bdi> and <bdi><a href="/tasks/ENG-8">ENG-8 Title</a></bdi></p>',
    ],
    ["<b>bold</b>", '<p dir="auto">&lt;b&gt;bold&lt;/b&gt;</p>'],
    [
      "- [x] done\n- [ ] open",
      '<ul><li data-checked="true"><label><input type="checkbox" disabled="" checked=""/></label><div><p dir="auto">done</p></div></li><li data-checked="false"><label><input type="checkbox" disabled=""/></label><div><p dir="auto">open</p></div></li></ul>',
    ],
    [
      "| a | b |\n| :-: | --: |\n| 1 | 2 |",
      '<table><thead><tr><th style="text-align:center">a</th><th style="text-align:right">b</th></tr></thead><tbody><tr><td style="text-align:center">1</td><td style="text-align:right">2</td></tr></tbody></table>',
    ],
    [
      "Duplicate of ENG-7 (see **ENG-8** and ENG-9: done).",
      '<p dir="auto">Duplicate of <a href="/tasks/ENG-7">ENG-7</a> (see <strong><a href="/tasks/ENG-8">ENG-8</a></strong> and <a href="/tasks/ENG-9">ENG-9</a>: done).</p>',
    ],
    [
      "UTF-8, ISO-8601, and OPS-12 stay plain",
      '<p dir="auto">UTF-8, ISO-8601, and OPS-12 stay plain</p>',
    ],
    ["`ENG-7`", '<p dir="auto"><code>ENG-7</code></p>'],
    ["```\nENG-7\n```", "<pre><code>ENG-7</code></pre>"],
    ["    ENG-7", "<pre><code>ENG-7</code></pre>"],
    [
      "[see ENG-7](https://example.test/x)",
      '<p dir="auto"><a href="https://example.test/x" target="_blank" rel="noopener noreferrer">see ENG-7</a></p>',
    ],
    [
      "https://example.test/ENG-7",
      '<p dir="auto"><a href="https://example.test/ENG-7" target="_blank" rel="noopener noreferrer">https://example.test/ENG-7</a></p>',
    ],
    [
      "![ENG-7 diagram](https://example.test/ENG-7.png)",
      '<p dir="auto"><a href="https://example.test/ENG-7.png" target="_blank" rel="noopener noreferrer">ENG-7 diagram</a></p>',
    ],
    [
      "ENG-7@example.test user@ENG-7.test example.test/ENG-7 /tasks/ENG-7 ENG-7/sub ENG-7.png mailto:ENG-7 ENG-7:8080 ENG-7?a=1 ENG-7#top",
      '<p dir="auto">ENG-7@example.test user@ENG-7.test example.test/ENG-7 /tasks/ENG-7 ENG-7/sub ENG-7.png mailto:ENG-7 ENG-7:8080 ENG-7?a=1 ENG-7#top</p>',
    ],
    [
      "XENG-7 ENG-7a foo_ENG-7 ENG-7_bar foo-ENG-7 ENG-7-1 ENG-0 ENG-01 eng-7",
      '<p dir="auto">XENG-7 ENG-7a foo_ENG-7 ENG-7_bar foo-ENG-7 ENG-7-1 ENG-0 ENG-01 eng-7</p>',
    ],
  ])("renders %j", (markdown, rendered) => {
    expect(html(markdown)).toBe(`<div>${rendered}</div>`);
  });
});
