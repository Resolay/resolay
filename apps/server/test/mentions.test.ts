import { expect, test } from "vitest";
import { markdownReader, mentionedHandles } from "../src/domain/tasks.ts";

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
  ["a package name", "Install @scope/package or ask @reviewer", ["reviewer"]],
  ["a package starting with a digit", "@scope/2fa", []],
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
  ["paired by a slash", "@ada/@bob", ["ada", "bob"]],
  ["before a slash and space", "@ada/ ", ["ada"]],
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
  const work = (size: number) => {
    const text = `@ada\n${"> # a\nb\n".repeat(size)}`;
    const env = { lazyLines: 0 };
    const tokens = markdownReader(false).parse(text, env);
    expect(mentionedHandles(text)).toEqual(["ada"]);
    expect(env.lazyLines).toBeGreaterThan(0);
    return env.lazyLines + tokens.length;
  };
  const short = work(250);
  expect(work(4000) / short).toBeLessThan(64);
});

test("a mention in a table after a long one with short cells is found", () => {
  const cells = "|1|0|1|0|1|0|1|0|1|0|\n";
  const long = `${cells}${"|-".repeat(10)}|\n${cells.repeat(220)}`;
  const body = `${long}\n| \` | \` |\n| - | - |\n| \` | @ada | \` |`;
  expect(mentionedHandles(body)).toEqual(["ada"]);
});

test("a table with many columns and missing cells is read as fewer than four tokens for each character", () => {
  const table = `${"|a".repeat(128)}|\n${"|-".repeat(128)}|\n${"b\n".repeat(9700)}`;
  const tokens = markdownReader(false).parse(table, {}).length;
  expect(tokens / table.length).toBeLessThan(4);
  expect(mentionedHandles(`@ada\n\n${table}`)).toEqual(["ada"]);
});
