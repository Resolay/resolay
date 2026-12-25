import fc from "fast-check";
import { expect, test } from "vitest";
import {
  type NamedKind,
  taskNamesIn,
} from "../src/domain/task-ids-in-pull-request.ts";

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
])("the description %j names %j", (description, names) => {
  expect(namesIn({ description })).toEqual(names);
});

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

test("every name found in any text is an identifier that the text contains", () => {
  const part = fc.oneof(
    identifier,
    fc.constantFrom("fixes ", "skip ", "-", ".", ", ", " and ", "\n", "`", ">"),
    fc.string({ maxLength: 5 }),
  );
  const text = fc.array(part, { maxLength: 12 }).map((parts) => parts.join(""));
  fc.assert(
    fc.property(text, text, text, (branch, title, description) => {
      const all = [branch.toUpperCase(), title, description]
        .join("\n")
        .replace(/[*_[\]]/g, "");
      for (const name of Object.keys(namesIn({ branch, title, description }))) {
        expect(name).toMatch(/^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,8}$/);
        expect(all).toContain(name);
      }
    }),
  );
});
