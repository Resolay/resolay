import { expect, test } from "vitest";
import { excerpt } from "../src/db/activity.ts";
import { expectProportionalWork } from "./growth.ts";

test.each([
  ["<div>one <b>two</b></div>", "one two"],
  ["<!-- a > b --> one <!-- c --> two", "one two"],
  ["<div>\n1 < 2", "1 < 2"],
  ["<div>one <!-- two <b>three</b>", "one three"],
  ["<!-- one", "<!-- one"],
  ["one <a href=x\u3000title=y>two</a>\u3000three", "one two three"],
  ["| a | b |\n| - | - |\n| c |\n\nd", "a b c d"],
  ["> a\nb\n> c\n\nd", "a b c d"],
])("the excerpt of %j is %j", (body, text) => {
  expect(excerpt(body)).toBe(text);
});

test.each([
  [1000, (size: number) => `<div>${"<".repeat(size)}`],
  [1000, (size: number) => "<!--a>\n".repeat(size)],
  [60, (size: number) => `a <a b=${"\u3000".repeat(size)}`],
  [
    16,
    (size: number) =>
      `${"|a".repeat(size)}|\n${"|-".repeat(size)}|\n${"b\n".repeat(size)}`,
  ],
  [150, (size: number) => "> # a\nb\n".repeat(size)],
])(
  "the work for an excerpt grows in proportion to its text, case %#",
  (size, textOf) => {
    expectProportionalWork(excerpt, textOf, size);
  },
);
