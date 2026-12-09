import { describe, expect, test } from "vitest";
import {
  type CommandGroup,
  matchingCommands,
  mergedByLabel,
} from "./commands.ts";

const run = () => {};

const groups: CommandGroup[] = [
  {
    label: "Navigate",
    commands: [
      { id: "inbox", label: "Go to Inbox", run },
      { id: "my-tasks", label: "Go to My tasks", run },
    ],
  },
  {
    label: "Create",
    commands: [{ id: "create", label: "Create new task", run }],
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
        commands: [{ id: "status", label: "Change status…", run }],
      },
      {
        label: "ENG-1",
        commands: [{ id: "subscribe", label: "Subscribe", run }],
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
