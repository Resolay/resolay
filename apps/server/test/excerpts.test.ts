import { expect, test } from "vitest";
import { excerpt } from "../src/db/activity.ts";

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
