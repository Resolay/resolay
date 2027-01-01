import {
  ActorId,
  LabelId,
  OutcomeId,
  ProjectId,
  StatusId,
  TaskChanges,
  TaskId,
} from "@resolay/schema";
import { expect, test } from "vitest";
import { describeChange, moveReason, type Names } from "./changes.ts";

const ada = ActorId.parse("0190f6a0-0000-7000-8000-00000000000a");
const bob = ActorId.parse("0190f6a0-0000-7000-8000-00000000000b");
const todo = StatusId.parse("0190f6a0-0000-7000-8000-000000000501");
const done = StatusId.parse("0190f6a0-0000-7000-8000-000000000502");
const todoElsewhere = StatusId.parse("0190f6a0-0000-7000-8000-000000000503");
const api = LabelId.parse("0190f6a0-0000-7000-8000-000000000601");
const web = LabelId.parse("0190f6a0-0000-7000-8000-000000000602");
const eng = ProjectId.parse("0190f6a0-0000-7000-8000-000000000701");
const ops = ProjectId.parse("0190f6a0-0000-7000-8000-000000000702");
const visibleTask = TaskId.parse("0190f6a0-0000-7000-8000-000000000801");
const unknownTask = TaskId.parse("0190f6a0-0000-7000-8000-000000000802");
const visibleOutcome = OutcomeId.parse("0190f6a0-0000-7000-8000-000000000901");
const hiddenOutcome = OutcomeId.parse("0190f6a0-0000-7000-8000-000000000902");

const display = new Map<string, string>([
  [ada, "Ada"],
  [bob, "Bob"],
  [todo, "Todo"],
  [done, "Done"],
  [todoElsewhere, "Todo"],
  [api, "API"],
  [web, "Web"],
]);
const name = (id: string) => display.get(id) ?? "?";
const knownTasks = new Map<string, string>([[visibleTask, "ENG-7"]]);
const names: Names = {
  actor: name,
  status: name,
  label: name,
  task: (id) => knownTasks.get(id),
  outcome: (id) => (id === visibleOutcome ? "Launch" : undefined),
};

function describe(changes: unknown) {
  return describeChange(TaskChanges.parse(changes), names);
}

const linked = "https://github.com/acme/web/pull/128";

test.each<[string[], unknown]>([
  [
    [
      "created the task",
      "assigned the task to Ada",
      "delegated the task to Bob",
    ],
    {
      title: { from: null, to: "Ship it" },
      statusId: { from: null, to: todo },
      assigneeId: { from: null, to: ada },
      delegateId: { from: null, to: bob },
    },
  ],
  [
    ["created the task"],
    {
      title: { from: null, to: "Ship it" },
      assigneeId: { from: null, to: null },
      delegateId: { from: null, to: null },
    },
  ],
  [
    ["moved the task from Todo to Done"],
    { statusId: { from: todo, to: done } },
  ],
  [
    ["added the label Web", "removed the label API"],
    { labelIds: { from: [api], to: [web] } },
  ],
  [
    [
      "renamed the task to “New”",
      "set the priority to High",
      "removed the due date",
    ],
    {
      title: { from: "Old", to: "New" },
      priority: { from: 0, to: 2 },
      dueOn: { from: "2026-12-31", to: null },
    },
  ],
  [
    [
      "moved the task from ENG-1 to OPS-3",
      "moved the task from Todo to Done",
      "removed the label API",
    ],
    {
      projectId: { from: eng, to: ops },
      identifier: { from: "ENG-1", to: "OPS-3" },
      statusId: { from: todo, to: done },
      labelIds: { from: [api], to: [] },
    },
  ],
  [
    ["moved the task from ENG-1 to OPS-3"],
    {
      projectId: { from: eng, to: ops },
      identifier: { from: "ENG-1", to: "OPS-3" },
      statusId: { from: todo, to: todoElsewhere },
    },
  ],
  [
    ["archived the task"],
    { archivedAt: { from: null, to: "2026-12-06T09:00:00Z" } },
  ],
  [
    ["restored the task"],
    { archivedAt: { from: "2026-12-06T09:00:00Z", to: null } },
  ],
  [
    ["added the task to project Launch"],
    { outcomeId: { from: null, to: visibleOutcome } },
  ],
  [
    ["removed the task from project Launch"],
    { outcomeId: { from: visibleOutcome, to: null } },
  ],
  [
    ["removed the task from a project", "added the task to project Launch"],
    { outcomeId: { from: hiddenOutcome, to: visibleOutcome } },
  ],
  [["linked acme/web#128"], { pullRequest: { from: null, to: linked } }],
  [["unlinked acme/web#128"], { pullRequest: { from: linked, to: null } }],
  [["followed acme/web#128"], { pullRequest: { from: linked, to: linked } }],
  [["linked a pull request"], { pullRequest: { from: null, to: "elsewhere" } }],
])("says %j", (sentences, changes) => {
  expect(describe(changes)).toEqual(sentences);
});

test("a hand-back names the assignee as the one who gets the task", () => {
  expect(
    describeChange(
      { delegateId: { from: bob, to: null } },
      { ...names, actorId: bob },
    ),
  ).toEqual(["handed the task back to the assignee"]);
});

test("a dependency names a task the page knows by its identifier, and any other as a task", () => {
  expect(
    describe({ blockerIds: { from: [], to: [visibleTask, unknownTask] } }),
  ).toEqual(["made the task wait for ENG-7", "made the task wait for a task"]);
  expect(
    describe({ blockerIds: { from: [visibleTask, unknownTask], to: [] } }),
  ).toEqual([
    "stopped the task from waiting for ENG-7",
    "stopped the task from waiting for a task",
  ]);
  expect(
    describe({ blockingIds: { from: [unknownTask], to: [visibleTask] } }),
  ).toEqual([
    "made ENG-7 wait for the task",
    "stopped a task from waiting for the task",
  ]);
});

test.each([
  ["draft", "is a draft"],
  ["opened", "is open"],
  ["review", "is in review"],
  ["merged", "was merged"],
] as const)("a move at the %s stage says why", (stage, words) => {
  const url = "https://github.com/acme/web/pull/128";
  const changes = TaskChanges.parse({
    statusId: { from: todo, to: done },
    pullRequest: { from: url, to: url, stage },
  });
  const reason = { url, name: "acme/web#128", lead: "because", words };
  expect(moveReason(changes)).toEqual(reason);
  expect(describeChange(changes, names)).toEqual([
    "moved the task from Todo to Done",
  ]);
});

test("a move without a recorded stage names the pull request alone", () => {
  const url = "https://github.com/acme/web/pull/128";
  const changes = TaskChanges.parse({
    statusId: { from: todo, to: done },
    pullRequest: { from: url, to: url },
  });
  expect(moveReason(changes)).toEqual({
    url,
    name: "acme/web#128",
    lead: "because of",
    words: "",
  });
  expect(describeChange(changes, names)).toEqual([
    "moved the task from Todo to Done",
  ]);
});
