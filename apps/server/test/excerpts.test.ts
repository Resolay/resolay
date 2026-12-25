import { expect, test } from "vitest";
import { phrasedContent } from "../src/chat/content.ts";
import {
  excerpt as cutExcerpt,
  lineExcerpt as excerpt,
} from "../src/domain/excerpt.ts";
import { digestMessage } from "../src/email/digest-message.ts";

test.each([
  ["<div>one <b>two</b></div>", "one two"],
  ["<!-- a > b --> one <!-- c --> two", "one two"],
  ["<div>\n1 < 2", "1 < 2"],
  ["<div>one <!-- two <b>three</b>", "one <!-- two three"],
  ["<!-- one", "<!-- one"],
  ["one <a href=x\u3000title=y>two</a>\u3000three", "one two three"],
  ["a=1\n\n[仕様](docs/設計\u3000案.md)", "a=1 仕様"],
  ["a=1\n\n[仕様][x]\n\n[x]:\u3000docs/設計.md", "a=1 仕様"],
  ["| a | b |\n| - | - |\n| c |\n\nd", "a b c d"],
  ["> a\nb\n> c\n\nd", "a b c d"],
  [
    "\\<b> &lt;b&gt; `<b>` <https://a.example>",
    "<b> <b> <b> https://a.example",
  ],
  ['one <img alt="a > b"> two', "one two"],
  ["if (a<b && c>d) 設計", "if (a<b && c>d) 設計"],
])("the excerpt of %j is %j", (body, text) => {
  expect(excerpt(body)).toBe(text);
});

const hidden = (length: number) => `<!--${"-".repeat(length - 7)}-->`;

test("a body of 800 characters is read to its end", () => {
  expect(excerpt(`${hidden(797)}\n\na`)).toBe("a");
  expect(excerpt(`${hidden(797)}\n\n😀`)).toBe("😀");
});

test.each(["a", "😀"])(
  "%s after the first 800 characters does not change the excerpt",
  (character) => {
    const start = `one${hidden(797)}`;
    expect(excerpt(`${start}${character}`)).toBe("one…");
    expect(excerpt(`${start}${character}${"\n\n[b](c)".repeat(1000)}`)).toBe(
      "one…",
    );
  },
);

test("the cut keeps a character of two code units whole", () => {
  const start = `${hidden(797)}\n\n`;
  expect(excerpt(`${start}😀b`)).toBe("😀…");
  expect(excerpt("😀".repeat(801))).toBe(`${"😀".repeat(199)}…`);
});

test("a shortened body with a text of 200 characters ends with an ellipsis", () => {
  const text = "a".repeat(200);
  expect(excerpt(`${text}${hidden(600)}`)).toBe(text);
  expect(excerpt(`${text}${hidden(600)}b`)).toBe(`${"a".repeat(199)}…`);
});

const wideTable = `${"|a".repeat(130)}|\n${"|-".repeat(130)}|\n${"b\n".repeat(138)}`;

test("the excerpt of a table with many columns starts with its cells", () => {
  expect(excerpt(wideTable)).toBe(`${"a ".repeat(99)}a…`);
});

test.each([
  ["wide spaces in a tag", `<a b=${"\u3000".repeat(795)}`],
  ["a table with many columns", wideTable],
  ["800 open brackets", "[".repeat(801)],
  ["800 empty links", "[](".repeat(268)],
  ["800 repeated star markers", "*a ".repeat(268)],
])("the work for %s is close to that for a small table", (_name, body) => {
  const fastest = (text: string) =>
    Math.min(
      ...Array.from({ length: 10 }, () => {
        const start = performance.now();
        excerpt(text);
        return performance.now() - start;
      }),
    );
  const small = fastest(`| a | b |\n| - | - |\n${"| c | d |\n".repeat(78)}`);
  expect(fastest(body) / small).toBeLessThan(16);
});

test("on one line, the spaces of code collapse", () => {
  expect(excerpt("```\nif x:\n    a  = 1\n```\n\n`c  d`")).toBe(
    "if x: a = 1 c d",
  );
});

test("an image without a description shows as Image", () => {
  expect(excerpt("![](https://a.example/x.png)")).toBe("Image");
  expect(excerpt("![ ](https://a.example/x.png) of ![May](x)")).toBe(
    "Image of May",
  );
});

test.each([
  [
    "inline code with a star",
    "Use `grep '*critical' logs`.",
    "Use grep '*critical' logs.",
  ],
  ["inline code with a link opening", "`[foo](bar`", "[foo](bar"],
  ["a code block", "```\n*a [b](c\n```", "*a [b](c"],
  ["an earlier paragraph", "Files \\*a and [b](c", "Files *a and [b](c"],
  ["a finished link", "[the *a](https://a.example)", "the *a"],
])("the cut of a later link leaves %s as it is", (_name, before, text) => {
  const label = `[Notes](https://a.example/${"x".repeat(3000)})`;
  expect(excerpt(`${before}\n\n${label}`)).toBe(`${text} Notes…`);
  expect(emailed(`${before}\n\n${label}`).quoted).toEqual([
    `> ${text}`,
    "> Notes…",
  ]);
});

test("the cut leaves code and finished text in the last paragraph as they are", () => {
  const tail = `${"x".repeat(3000)}`;
  expect(excerpt(`Use \`*a\` and **the \\*b** ${tail}`)).toMatch(
    /^Use \*a and the \*b x+…$/,
  );
  expect(excerpt(`[**Bold** \`*a\` Notes](https://a.example/${tail})`)).toBe(
    "Bold *a Notes…",
  );
});

const taskUrl = "https://resolay.example.test/tasks/ENG-42";
const links = {
  settings: new URL("https://resolay.example.test/settings"),
  unsubscribePage: new URL("https://resolay.example.test/unsubscribe"),
  oneClickUnsubscribe: new URL("https://resolay.example.test/one-click"),
};

function emailed(body: string) {
  const content = phrasedContent(
    { around: ["Alice commented on", ""], body },
    { task: { identifier: "ENG-42", title: "Export" }, taskUrl },
  );
  const { text, html } = digestMessage([{ taskUrl, lines: [content] }], links);
  return {
    quoted: text.split("\n").filter((line) => line.startsWith(">")),
    html:
      /<blockquote style="white-space:pre-wrap">(.*)<\/blockquote>/s.exec(
        html,
      )?.[1] ?? null,
  };
}

test.each([
  ["bold", "a **b** c", ["a b c"]],
  ["a link", "see [the notes](https://a.example/x)", ["see the notes"]],
  ["inline code", "run `pnpm test`", ["run pnpm test"]],
  [
    "a code block",
    "```ts\none = 1\ntwo = 2\n```\nend",
    ["one = 1", "two = 2", "end"],
  ],
  ["a list", "- one\n- two\n  1. three", ["one", "two", "three"]],
  ["a table", "| a | b |\n| - | - |\n| c | d |", ["a b", "c d"]],
  ["a quote", "> one\n> two\n\nthree", ["one two", "three"]],
  ["mentions", "**@bob** see ENG-7", ["@bob see ENG-7"]],
  ["an HTML comment", "one <!-- hidden --> two", ["one two"]],
  ["an image", "![Chart of May](https://a.example/x.png)", ["Chart of May"]],
  ["an image without a description", "![](https://a.example/x.png)", ["Image"]],
  [
    "the indentation and inner spaces of code",
    "Run  this:\n\n```\nif x:\n    a  = 1\n\n\tb\n```\n\nand  `c  d`",
    ["Run this:", "if x:", "    a  = 1", "\tb", "and c  d"],
  ],
])("an email shows %s as text", (_name, body, lines) => {
  expect(emailed(body)).toEqual({
    quoted: lines.map((line) => `> ${line}`),
    html: lines.join("<br>"),
  });
});

test.each(["", " \n\n ", "<!-- hidden -->", "---", "> \n>", "- \n- ", "[](x)"])(
  "an email leaves out the quote of the body %j, which has no text",
  (body) => {
    expect(emailed(body)).toEqual({ quoted: [], html: null });
  },
);

test("an email quote cut inside a link has at most 500 characters and no part of the link's address", () => {
  const body = `One\n\n${"a".repeat(480)}\n\n[Notes](https://a.example/${"b".repeat(3000)})`;
  const { quoted, html } = emailed(body);
  expect(quoted).toEqual(["> One", `> ${"a".repeat(480)}`, "> Notes…"]);
  expect(html).toBe(
    `One<br>${"a".repeat(480)}<br>Notes<a href="${taskUrl}">…</a>`,
  );
  const [long = ""] = emailed("😀".repeat(501)).quoted;
  expect(long).toBe(`> ${"😀".repeat(499)}…`);
});

test("a mark that opens and closes in different lines of a cut body stays, whatever the separator is", () => {
  const body = `*one\n\ntwo\\*\n\n${"a".repeat(4000)}`;
  const inLines = cutExcerpt(body, { length: 500, separator: "\n" });
  const inOneLine = cutExcerpt(body, { length: 500, separator: " " });
  expect(inLines.text.startsWith("*one\ntwo*\n")).toBe(true);
  expect(inLines.text.replaceAll("\n", " ")).toBe(inOneLine.text);
});

test.each([
  ["open brackets", "["],
  ["empty links", "[]("],
  ["star markers", "*a "],
  ["table rows", "| a | b |\n", "| - | - |\n"],
  ["quoted lines", "> a\n"],
  ["HTML comment openings", "<!--"],
])(
  "the work for an email quote does not grow with a long body of %s",
  (_name, part, delimiter = "") => {
    const fastest = (length: number) => {
      const body = part + delimiter + part.repeat(length / part.length);
      return Math.min(
        ...Array.from({ length: 10 }, () => {
          const start = performance.now();
          emailed(body);
          return performance.now() - start;
        }),
      );
    };
    expect(fastest(200_000) / fastest(4_000)).toBeLessThan(8);
  },
);

test.each([
  [
    "a cut inline link",
    `[Notes](https://example.test/${"a".repeat(100)})`,
    "One One Notes…",
  ],
  [
    "a cut link label",
    `[Notes ${"a".repeat(100)}](https://example.test)`,
    `One One Notes ${"a".repeat(15)}…`,
  ],
  ["a cut reference link", `[Notes][ref-${"a".repeat(100)}]`, "One One Notes…"],
  [
    "a cut image",
    `![Chart](https://example.test/${"a".repeat(100)})`,
    "One One Chart…",
  ],
  [
    "a cut code span",
    `\`code ${"a".repeat(100)}\``,
    `One One code ${"a".repeat(16)}…`,
  ],
  [
    "a cut star emphasis",
    `**important ${"a".repeat(100)}**`,
    `One One important ${"a".repeat(10)}…`,
  ],
  [
    "a cut underscore emphasis",
    `_important ${"a".repeat(100)}_`,
    `One One important ${"a".repeat(11)}…`,
  ],
  [
    "a cut strikethrough",
    `~~removed ${"a".repeat(100)}~~`,
    `One One removed ${"a".repeat(12)}…`,
  ],
])(
  "a shortened body keeps the text of %s without cut markers",
  (_name, tail, expected) => {
    const link = `[One](https://example.test/${"x".repeat(360)})`;
    const body = `${link} ${link} ${tail}`;
    expect(excerpt(body)).toBe(expected);
  },
);

test("plain brackets and asterisks stay when the body is not cut", () => {
  expect(excerpt("Check [open and *plain")).toBe("Check [open and *plain");
  expect(excerpt("Status [1] is 2 * 3 for foo_bar")).toBe(
    "Status [1] is 2 * 3 for foo_bar",
  );
});

test("a cut body keeps plain brackets, glob stars, spaced stars and underscores in its first 199 code points", () => {
  const body = `Use [x] and *.md files for 2 * 3 and foo_bar ${"a".repeat(800)}`;
  expect(excerpt(body)).toBe(`${body.slice(0, 199)}…`);
});

test("one very long link keeps its label within the code point limit without splitting a surrogate pair", () => {
  expect(excerpt(`[Notes](https://example.test/${"a".repeat(900)})`)).toBe(
    "Notes…",
  );
  expect(
    excerpt(`[**Bold** Notes](https://example.test/${"a".repeat(900)})`),
  ).toBe("Bold Notes…");
  const emojiLabel = `[${"x".repeat(198)}😀${"y".repeat(700)}](https://example.test)`;
  const result = excerpt(emojiLabel);
  expect(result).toBe(`${"x".repeat(198)}😀…`);
  expect([...result]).toHaveLength(200);
});
