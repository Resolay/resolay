import { describe, expect, test } from "vitest";
import {
  type CommandGroup,
  matchingCommands,
  mergedByLabel,
  splitAtMatches,
} from "./commands.ts";

const action = { icon: null, run: () => {} };

const groups: CommandGroup[] = [
  {
    label: "Navigate",
    commands: [
      { id: "inbox", label: "Go to Inbox", ...action },
      { id: "my-tasks", label: "Go to My tasks", ...action },
    ],
  },
  {
    label: "Create",
    commands: [{ id: "create", label: "Create new task", ...action }],
  },
];

describe("matchingCommands", () => {
  test("an empty query keeps every command in its group", () => {
    expect(matchingCommands(groups, "  ")).toEqual(groups);
  });

  test("every word of the query must appear in the label, in any case and order", () => {
    expect(
      matchingCommands(groups, "TASKS go").map(({ label, commands }) => [
        label,
        commands.map(({ id }) => id),
      ]),
    ).toEqual([["Navigate", ["my-tasks"]]]);
  });

  test("a group with no matching command is left out", () => {
    expect(matchingCommands(groups, "inbox").map(({ label }) => label)).toEqual(
      ["Navigate"],
    );
    expect(matchingCommands(groups, "nothing")).toEqual([]);
  });
});

describe("mergedByLabel", () => {
  test("commands registered under the same label join one group in registration order", () => {
    const merged = mergedByLabel([
      {
        label: "ENG-1",
        commands: [{ id: "status", label: "Change status…", ...action }],
      },
      {
        label: "ENG-1",
        commands: [{ id: "subscribe", label: "Subscribe", ...action }],
      },
    ]);
    expect(
      merged.map(({ label, commands }) => [
        label,
        commands.map(({ id }) => id),
      ]),
    ).toEqual([["ENG-1", ["status", "subscribe"]]]);
  });
});

describe("splitAtMatches", () => {
  test.each([
    ["Go to Inbox", " ", ["Go to Inbox"]],
    ["Go to Inbox", "INBOX go", ["", "Go", " to ", "Inbox", ""]],
    ["Go to Inbox", "in inbox", ["Go to ", "Inbox", ""]],
    ["Fix (a.b) and axb", "a.b) [", ["Fix (", "a.b)", " and axb"]],
    ["Go to İzmir", "zmir", ["Go to İ", "zmir", ""]],
  ])(
    "%j typed with %j puts each typed word at an odd place",
    (text, query, parts) => {
      expect(splitAtMatches(text, query)).toEqual(parts);
    },
  );
});
