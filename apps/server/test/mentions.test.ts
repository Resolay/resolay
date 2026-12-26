import { expect, test } from "vitest";
import { mentionedHandles } from "../src/domain/tasks.ts";

test.each([
  ["inline code", "Run `@ada` with @bob", ["bob"]],
  ["inline code with a longer delimiter", "`` a ` @ada `` @bob", ["bob"]],
  ["inline code over two quoted lines", "> `one\n> @ada` @bob", ["bob"]],
  ["inline code in a link label", "[`@ada`](/x) @bob", ["bob"]],
  ["inline code in a table", "| a |\n| --- |\n| `@ada` @bob |", ["bob"]],
  ["a fenced block", "```\n@ada\n```\n@bob", ["bob"]],
  ["a fenced block with tildes", "~~~ts\r\n@ada\r\n~~~\r\n@bob", ["bob"]],
  ["the info string of a fenced block", "``` @ada\nx\n```\n@bob", ["bob"]],
  ["an unclosed fenced block", "@bob\n\n```\n@ada", ["bob"]],
  ["a fenced block in a list", "- @bob\n  ```\n  @ada\n  ```", ["bob"]],
  ["the address of a refused link", "[a](ftp://x/`@ada`) @bob", ["bob"]],
  ["an indented block", "@bob\n\n    @ada", ["bob"]],
])("a handle in %s is no mention", (_name, body, handles) => {
  expect(mentionedHandles(body)).toEqual(handles);
});

test.each([
  ["both in code and outside of it", "@bob `@ada` @ada @bob", ["bob", "ada"]],
  ["next to code", "`x`@ada`y`", ["ada"]],
  ["after an unmatched backtick", "a ` b @ada", ["ada"]],
  ["between escaped backticks", "\\`@ada\\`", ["ada"]],
  ["on an indented line of a paragraph", "text\n    @ada", ["ada"]],
  ["next to punctuation", "(@ada), **@bob**: @cal.", ["ada", "bob", "cal"]],
  ["before an escaped underscore", "@ada\\_x", ["ada"]],
  ["in a link label", "[@ada_](/x)", ["ada_"]],
  ["in a link address", "https://example.test/`@ada`", ["ada"]],
  ["after a refused link with a backtick", "[a](ftp://x/`) `@ada` b", ["ada"]],
  [
    "after a refused link with an encoded tab",
    "[a](<java&#9;script:`>) `@ada` b",
    ["ada"],
  ],
  ["in a link reference", "[x]: https://example.test/@ada", ["ada"]],
  [
    "between backticks of other table cells",
    "| ` | @ada | ` |\n| --- | --- | --- |",
    ["ada"],
  ],
  ["in HTML", "<div>\n@Ada\n</div>", ["ada"]],
])("a handle %s is a mention", (_name, body, handles) => {
  expect(mentionedHandles(body)).toEqual(handles);
});

test("the work to find mentions grows in proportion to the text", () => {
  const fastest = (size: number) => {
    const text = `@ada\n${"> # a\nb\n".repeat(size)}`;
    return Math.min(
      ...Array.from({ length: 5 }, () => {
        const start = performance.now();
        mentionedHandles(text);
        return performance.now() - start;
      }),
    );
  };
  const short = fastest(250);
  expect(fastest(4000) / short).toBeLessThan(64);
});

test("a mention in a table after a long one with short cells is found", () => {
  const cells = "|1|0|1|0|1|0|1|0|1|0|\n";
  const long = `${cells}${"|-".repeat(10)}|\n${cells.repeat(220)}`;
  const body = `${long}\n| \` | \` |\n| - | - |\n| \` | @ada | \` |`;
  expect(mentionedHandles(body)).toEqual(["ada"]);
});

test("the work to find mentions in a table with many columns is close to that in one with all cells", () => {
  const fastest = (table: string) =>
    Math.min(
      ...Array.from({ length: 5 }, () => {
        const start = performance.now();
        mentionedHandles(`@ada\n\n${table}`);
        return performance.now() - start;
      }),
    );
  const all = fastest(`| a | b |\n| - | - |\n${"| c | d |\n".repeat(2000)}`);
  const missing = fastest(
    `${"|a".repeat(128)}|\n${"|-".repeat(128)}|\n${"b\n".repeat(9700)}`,
  );
  expect(missing / all).toBeLessThan(7);
});
