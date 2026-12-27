import fc from "fast-check";
import { expect, test } from "vitest";
import {
  type NamedKind,
  taskNamesIn,
} from "../src/domain/task-ids-in-pull-request.ts";
import { markdownReader } from "../src/domain/tasks.ts";

const publicUrl = new URL("https://resolay.example");
const namesIn = (texts: {
  branch?: string;
  title?: string;
  description?: string | null;
}) =>
  Object.fromEntries(
    taskNamesIn(
      { branch: "main", title: "", description: null, ...texts },
      publicUrl,
    ),
  );

test.each([
  ["eng-42", ["ENG-42"]],
  ["eng-42-csv-export", ["ENG-42"]],
  ["ada/Eng-42_csv", ["ENG-42"]],
  ["feature/eng-42-2nd-try", ["ENG-42"]],
  ["eng-42-web-7", ["ENG-42", "WEB-7"]],
  ["main", []],
  ["web-2024-10-01", []],
  ["release-1.2", []],
  ["eng-42.1", []],
  ["eng-042", []],
  ["eng-42a", []],
])("the branch %s names %j", (branch, names) => {
  expect(namesIn({ branch })).toEqual(
    Object.fromEntries(names.map((name) => [name, "closes"])),
  );
});

test.each<[string, Record<string, NamedKind>]>([
  ["ENG-42: export", { "ENG-42": "closes" }],
  ["ENG-42を修正", { "ENG-42": "closes" }],
  [
    "ENG-41/ENG-42, WEB-7",
    {
      "ENG-41": "closes",
      "ENG-42": "closes",
      "WEB-7": "closes",
    },
  ],
  ["Part of ENG-42", { "ENG-42": "contributes" }],
  [
    "Related to ENG-41 and fixes ENG-42",
    {
      "ENG-41": "relates",
      "ENG-42": "closes",
    },
  ],
  ["Ignore ENG-42", { "ENG-42": "skip" }],
  ["eng-42 in lower case", {}],
  ["CVE-2024-1234 in a dependency", {}],
  ["PRE-ENG-42", {}],
  ["Fixes [ENG-42][1]", { "ENG-42": "closes" }],
  ["**ENG-42**1", { "ENG-42": "closes" }],
  ["See https://tracker.example/issue/ENG-42", {}],
  ["See https://resolay.example/tasks/ENG-42", { "ENG-42": "closes" }],
])("the title %j names %j", (title, names) => {
  expect(namesIn({ title })).toEqual(names);
});

test.each<[string, Record<string, NamedKind>]>([
  ["ENG-42 without a word", {}],
  [
    "Fixes ENG-42, ENG-43 and WEB-7. Also ENG-9.",
    {
      "ENG-42": "closes",
      "ENG-43": "closes",
      "WEB-7": "closes",
    },
  ],
  [
    "**Closes:** [ENG-42](https://resolay.example/tasks/ENG-42)",
    {
      "ENG-42": "closes",
    },
  ],
  [
    "Resolves https://resolay.example/tasks/ENG-42#top",
    {
      "ENG-42": "closes",
    },
  ],
  ["Fixes https://github.com/acme/web/issues/1 ENG-42", {}],
  [
    "Refs ENG-42\nRelates to ENG-43\ntowards WEB-7",
    {
      "ENG-42": "contributes",
      "ENG-43": "relates",
      "WEB-7": "contributes",
    },
  ],
  [
    "Relates to ENG-42. Part of ENG-42. Fixes ENG-42.",
    {
      "ENG-42": "closes",
    },
  ],
  ["Fixes ENG-42. skip ENG-42", { "ENG-42": "skip" }],
  ["We have to fix\nENG-42 is another task", {}],
  ["<!-- Fixes ENG-1\nFixes ENG-2 -->\nFixes ENG-42", { "ENG-42": "closes" }],
  ["<!-- never closed\nFixes ENG-42", {}],
  ["```\nFixes ENG-1\n```\n> Fixes ENG-2\n`Fixes ENG-3`", {}],
  ["prefix ENG-42, auto-fix ENG-43", {}],
  ["Fixes [ENG-42][1]", { "ENG-42": "closes" }],
  [
    "Fixes [ENG-42][1]\n\n[1]: https://tracker.example/42",
    { "ENG-42": "closes" },
  ],
  ["Fixes ENG-42[1](https://tracker.example/42)", { "ENG-42": "closes" }],
  [
    "Fixes [the export](https://resolay.example/tasks/ENG-42), **ENG-43**",
    { "ENG-42": "closes", "ENG-43": "closes" },
  ],
  [
    "Fixes [ENG-1](https://resolay.example/tasks/ENG-42)",
    { "ENG-42": "closes" },
  ],
  ["Fixes\\\nENG-42", {}],
  ["- Fixes ENG-42\n- ENG-43", { "ENG-42": "closes" }],
  [
    "> [a](https://resolay.example/tasks/ENG-1) Fixes ENG-2\n\nFixes ENG-42",
    { "ENG-42": "closes" },
  ],
  ["<div>\nFixes ENG-1\n</div>\n\nFixes ENG-42", { "ENG-42": "closes" }],
  ["<b class=x>\nFixes ENG-1\n\nFixes ENG-42", { "ENG-42": "closes" }],
  ["a <!-- Fixes ENG-1 --> Fixes ENG-42", { "ENG-42": "closes" }],
  ["a <?x Fixes ENG-1 ?> Fixes ENG-42", { "ENG-42": "closes" }],
  ['a <b title="Fixes ENG-1">Fixes ENG-42</b>', { "ENG-42": "closes" }],
  ["a <b title=Fixes\u3000ENG-1>Fixes ENG-42</b>", { "ENG-42": "closes" }],
  ["a=1\u3000Fixes ENG-42\u3000b", { "ENG-42": "closes" }],
  [
    "[a=1\u3000https://tracker.example/ENG-1\u3000Fixes ENG-42](x)",
    { "ENG-42": "closes" },
  ],
  [
    "a=1\u3000Fixes https://resolay.example/tasks/ENG-42\u3000b",
    { "ENG-42": "closes" },
  ],
  [
    "Skip [ENG-1][進捗\u3000確認]\n\nhttps://a.example/?a=b\n\n[進捗\u3000確認]: https://resolay.example/tasks/ENG-42",
    { "ENG-42": "skip" },
  ],
  [
    "https://a.example/?a=b\n\nFixes [the\u3000export]\n\n[the\u3000export]: https://resolay.example/tasks/ENG-42",
    { "ENG-42": "closes" },
  ],
  ["\\<b a=x\u3000y Fixes ENG-42>", { "ENG-42": "closes" }],
  ["a \\<b a=x\u3000y Fixes ENG-42>", { "ENG-42": "closes" }],
  ["| a | b |\n| - | - |\n| Fixes ENG-42 | ENG-1 |", { "ENG-42": "closes" }],
])("the description %j names %j", (description, names) => {
  expect(namesIn({ description })).toEqual(names);
});

const paragraph = (length: number) => `${"a".repeat(length - 2)}\n\n`;

test("a description of 16,384 characters is read to its end", () => {
  const description = `${paragraph(16_372)}Fixes ENG-42`;
  expect(description).toHaveLength(16_384);
  expect(namesIn({ description })).toEqual({ "ENG-42": "closes" });
});

const log = "Fixes ENG-1\n".repeat(1_400);

test.each([
  ["a name", `${paragraph(16_358)}Fixes ENG-991`],
  ["a comment", `${paragraph(16_340)}a <!-- Fixes ENG-1 ${log}-->`],
  ["code", `${paragraph(16_340)}\`Fixes ENG-1 ${"b".repeat(20)}\``],
  ["a paragraph after them", `${paragraph(16_384)}Fixes ENG-1`],
  ["a fence", `\`\`\`\n${log}\n${log}\`\`\``],
  ["a comment of many lines", `<!--\n${log}\n${log}-->`],
  ["an indented log", log.replaceAll("Fixes", "    Fixes")],
])(
  "%s past the first 16,384 characters names no task, and the blocks before do",
  (_name, end) => {
    const description = `Fixes ENG-42\n\n${end}`;
    expect(description.length).toBeGreaterThan(16_384);
    for (const written of [description, description.replaceAll("\n", "\r\n")]) {
      expect(namesIn({ description: written })).toEqual({ "ENG-42": "closes" });
    }
  },
);

test("a longer description without a blank line names no task", () => {
  const description = `Fixes ENG-42\n${"a".repeat(16_384)}`;
  expect(namesIn({ description })).toEqual({});
});

test("a table with many columns is read as fewer than four tokens for each character", () => {
  const table = `${"|a".repeat(128)}|\n${"|-".repeat(128)}|\n${"b\n".repeat(7_900)}`;
  const tokens = markdownReader(true).parse(table, {}).length;
  expect(tokens / table.length).toBeLessThan(4);
  expect(namesIn({ description: `Fixes ENG-42\n\n${table}` })).toEqual({
    "ENG-42": "closes",
  });
});

test.each([
  ["wide spaces in a line", `a <a b=${"\u3000".repeat(2_000)}`],
  ["wide spaces at the start", `<a b=${"\u3000".repeat(2_000)}`],
])(
  "a description with %s is read promptly",
  (_name, description) => {
    expect(namesIn({ description })).toEqual({});
  },
  5_000,
);

test.each([
  ["close closes closed closing", "closes"],
  ["fix fixes fixed fixing", "closes"],
  ["resolve resolves resolved resolving", "closes"],
  ["complete completes completed completing", "closes"],
  ["implement implements implemented implementing", "closes"],
  ["ref refs references toward towards", "contributes"],
  ["skip ignore", "skip"],
])("each of the words %s before a task means %s", (words, kind) => {
  for (const word of words.split(" ")) {
    for (const written of [word, word.toUpperCase()]) {
      const description = `${written} ENG-42`;
      expect(namesIn({ description }), description).toEqual({ "ENG-42": kind });
    }
  }
});

const key = fc.stringMatching(/^[A-Z][A-Z0-9]{1,9}$/);
const identifier = fc
  .tuple(key, fc.integer({ min: 1, max: 999_999_999 }))
  .map(([team, number]) => `${team}-${number}`);

test("a branch made of an identifier and words names that task alone, in any case", () => {
  fc.assert(
    fc.property(
      identifier,
      fc.array(fc.stringMatching(/^[a-z]{1,8}$/), { maxLength: 3 }),
      fc.boolean(),
      (name, words, lower) => {
        const branch = [lower ? name.toLowerCase() : name, ...words].join("-");
        expect(namesIn({ branch: `work/${branch}` })).toEqual({
          [name]: "closes",
        });
      },
    ),
  );
});

test("the word Fixes before any identifier closes that task", () => {
  fc.assert(
    fc.property(identifier, (name) => {
      expect(namesIn({ description: `Fixes ${name}` })).toEqual({
        [name]: "closes",
      });
    }),
  );
});

test("a title names the identifier in it, and only identifiers that it contains", () => {
  const part = fc.oneof(
    identifier,
    fc.constantFrom("fixes ", "skip ", "-", ".", ", ", " and ", "*", "_", "["),
    fc.string({ maxLength: 5 }),
  );
  const text = fc.array(part, { maxLength: 8 }).map((parts) => parts.join(""));
  fc.assert(
    fc.property(text, identifier, text, (before, name, after) => {
      const title = `${before} | ${name} | ${after}`;
      const found = Object.keys(namesIn({ title }));
      expect(found).toContain(name);
      for (const each of found) {
        expect(each).toMatch(/^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,8}$/);
        expect(title).toContain(each);
      }
    }),
  );
});

test("a description names the tasks of its prose and none of its code, quotes and comments", () => {
  const leftOut = fc.constantFrom<(text: string) => string>(
    (text) => `\`${text}\``,
    (text) => `\`\`a \` ${text}\`\``,
    (text) => `\`a\n${text}\``,
    (text) => `    ${text}`,
    (text) => `\`\`\`\n${text}\n\`\`\``,
    (text) => `~~~~\n~~~\n${text}\n~~~\n~~~~`,
    (text) => `> a\n> > ${text}\n>\n> ${text}`,
    (text) => `<!-- a\n\n${text} -->`,
    (text) => `a <!-- ${text} --> b`,
  );
  const shown = fc.record({
    name: identifier,
    write: fc.constant((text: string) => text),
    prose: fc.constant(true),
  });
  const hidden = fc.record({
    name: identifier,
    write: leftOut,
    prose: fc.constant(false),
  });
  fc.assert(
    fc.property(fc.array(fc.oneof(shown, hidden)), (blocks) => {
      const description = blocks
        .map(({ name, write }) => write(`Fixes ${name}`))
        .join("\n\n");
      const prose = blocks.filter((block) => block.prose);
      expect(namesIn({ description })).toEqual(
        Object.fromEntries(prose.map(({ name }) => [name, "closes"])),
      );
    }),
  );
});
