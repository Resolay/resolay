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

test("a body of 2,000 characters is read to its end", () => {
  expect(excerpt(`${hidden(1997)}\n\na`)).toBe("a");
  expect(excerpt(`${hidden(1997)}\n\n😀`)).toBe("😀");
});

test.each(["a", "😀"])(
  "%s after the first 2,000 characters does not change the excerpt",
  (character) => {
    const start = `one${hidden(1997)}`;
    expect(excerpt(`${start}${character}`)).toBe("one…");
    expect(excerpt(`${start}${character}${"\n\n[b](c)".repeat(1000)}`)).toBe(
      "one…",
    );
  },
);

test("the cut keeps a character of two code units whole", () => {
  const start = `${hidden(1997)}\n\n`;
  expect(excerpt(`${start}😀b`)).toBe("😀…");
  expect(excerpt("😀".repeat(2001))).toBe(`${"😀".repeat(199)}…`);
});

test("a shortened body with a text of 200 characters ends with an ellipsis", () => {
  const text = "a".repeat(200);
  expect(excerpt(`${text}${hidden(1800)}`)).toBe(text);
  expect(excerpt(`${text}${hidden(1800)}b`)).toBe(`${"a".repeat(199)}…`);
});

const wideTable = `${"|a".repeat(325)}|\n${"|-".repeat(325)}|\n${"b\n".repeat(345)}`;

test("the excerpt of a table with many columns starts with its cells", () => {
  expect(excerpt(wideTable)).toBe(`${"a ".repeat(99)}a…`);
});

test.each([
  ["wide spaces in a tag", `<a b=${"\u3000".repeat(1995)}`],
  ["a table with many columns", wideTable],
  ["2,000 open brackets", "[".repeat(2001)],
  ["2,000 characters of empty links", "[](".repeat(668)],
  ["2,000 characters of star markers", "*a ".repeat(668)],
  [
    "link openings before many wide spaces",
    `${"\\[](".repeat(166)}${"\u00a0".repeat(1313)})x`.padEnd(20_000, "x"),
  ],
])("the work for %s is close to that for a small table", (_name, body) => {
  const fastest = (text: string) =>
    Math.min(
      ...Array.from({ length: 10 }, () => {
        const start = performance.now();
        excerpt(text);
        return performance.now() - start;
      }),
    );
  const small = fastest(`| a | b |\n| - | - |\n${"| c | d |\n".repeat(198)}`);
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

const address = `https://a.example/${"x".repeat(1800)}`;

test.each([
  ["a link", `[**Bold** Notes](${address})`, "Bold Notes"],
  [
    "a link with backticks",
    `[Go](https://a.example/\`FIRST\`/${"x".repeat(1800)})`,
    "Go",
  ],
  [
    "a link with an entity",
    `[Go](https://a.example/&#9;/${"x".repeat(1800)})`,
    "Go",
  ],
  [
    "a star before code",
    `Use \\*critical \`*\`\n\n<b></b>\n\n[ref]: ${address}`,
    "Use *critical *",
  ],
  [
    "a bracket before code",
    `Keep \\[ and \`]as written\`\n\n<b></b>\n\n[ref]: ${address}`,
    "Keep [ and ]as written",
  ],
  [
    "code before a link",
    `Use \`grep '*critical' logs\`.\n\n\`[foo](bar\`\n\n[Notes](${address})`,
    "Use grep '*critical' logs. [foo](bar Notes",
  ],
])(
  "%s keeps its text next to a 1,800-character address",
  (_name, body, text) => {
    expect(excerpt(body)).toBe(text);
    expect(emailed(body).quoted.join(" ").replaceAll("> ", "")).toBe(text);
  },
);

test("a link that is open after 2,000 characters shows as it was written", () => {
  const body = `[Notes](https://a.example/${"x".repeat(2000)})`;
  expect(excerpt(body)).toBe(`${body.slice(0, 199)}…`);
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
    ["Run this:", "if x:", "    a  = 1", "", "\tb", "and c  d"],
  ],
  ["code of only spaces", "a`  `b", ["a  b"]],
  [
    "the blank lines of a code block",
    "```\na\n\n  \n    b\n```",
    ["a", "", "  ", "    b"],
  ],
  [
    "the spaces around an image description",
    "left![ right ](x)end\n\nstatus![ ](x)ready",
    ["left right end", "status Image ready"],
  ],
  [
    "a line with only an HTML comment",
    "one\n<!-- hidden -->\ntwo",
    ["one two"],
  ],
])("an email shows %s as text", (_name, body, lines) => {
  expect(emailed(body)).toEqual({
    quoted: lines.map((line) => `> ${line}`),
    html: lines.join("<br>"),
  });
});

test.each([
  "",
  " \n\n ",
  "<!-- hidden -->",
  "---",
  "```\n \n```",
  "` `",
  "> \n>",
  "- \n- ",
  "[](x)",
])(
  "an email leaves out the quote of the body %j, which has no text",
  (body) => {
    expect(emailed(body)).toEqual({ quoted: [], html: null });
  },
);

test("an email quote cut inside a link has at most 500 characters and no part of the link's address", () => {
  const body = `One\n\n${"a".repeat(480)}\n\n[Notes about the release](https://a.example/${"x".repeat(1000)})`;
  const { quoted, html } = emailed(body);
  expect(quoted).toEqual([
    "> One",
    `> ${"a".repeat(480)}`,
    "> Notes about th…",
  ]);
  expect(html).toBe(
    `One<br>${"a".repeat(480)}<br>Notes about th<a href="${taskUrl}">…</a>`,
  );
  const [long = ""] = emailed("😀".repeat(501)).quoted;
  expect(long).toBe(`> ${"😀".repeat(499)}…`);
});

test("the text is the same whatever the separator is", () => {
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
    expect(fastest(200_000) / fastest(5_000)).toBeLessThan(8);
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

test("a long link label is cut without splitting a surrogate pair", () => {
  const emojiLabel = `[${"x".repeat(198)}😀${"y".repeat(700)}](https://example.test)`;
  const result = excerpt(emojiLabel);
  expect(result).toBe(`${"x".repeat(198)}😀…`);
  expect([...result]).toHaveLength(200);
});
