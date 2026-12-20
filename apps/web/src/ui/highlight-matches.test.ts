import { expect, test } from "vitest";
import { splitHighlights } from "./highlight-matches.ts";

test("a case-insensitive match preserves the label's spelling", () => {
  expect(splitHighlights("Create new task", ["cReAtE"])).toEqual([
    { start: 0, text: "Create", matched: true },
    { start: 6, text: " new task", matched: false },
  ]);
});

test("repeated matches and overlapping terms highlight each matching part", () => {
  expect(splitHighlights("Tasks for tasks", ["task", "asks"])).toEqual([
    { start: 0, text: "Tasks", matched: true },
    { start: 5, text: " for ", matched: false },
    { start: 10, text: "tasks", matched: true },
  ]);
});

test("an unmatched query leaves the whole label unmarked", () => {
  expect(splitHighlights("Go to Inbox", ["settings"])).toEqual([
    { start: 0, text: "Go to Inbox", matched: false },
  ]);
});

test("parentheses, asterisks and backslashes are matched literally", () => {
  expect(splitHighlights("Find (*\\) today", ["(", "*", "\\"])).toEqual([
    { start: 0, text: "Find ", matched: false },
    { start: 5, text: "(", matched: true },
    { start: 6, text: "*", matched: true },
    { start: 7, text: "\\", matched: true },
    { start: 8, text: ") today", matched: false },
  ]);
});

test("an empty query leaves the whole label unmarked", () => {
  for (const terms of [[], [""]]) {
    expect(splitHighlights("Go to Inbox", terms)).toEqual([
      { start: 0, text: "Go to Inbox", matched: false },
    ]);
  }
});

test("lowercase expansions preserve the original match boundaries", () => {
  expect(splitHighlights("İstanbul images", ["i", "images"])).toEqual([
    { start: 0, text: "İ", matched: true },
    { start: 1, text: "stanbul ", matched: false },
    { start: 9, text: "images", matched: true },
  ]);
});
