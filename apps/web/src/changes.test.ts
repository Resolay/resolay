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

test("a new task reads as created, with its first assignee and delegate", () => {
  expect(
    describe({
      title: { from: null, to: "Ship it" },
      statusId: { from: null, to: todo },
      assigneeId: { from: null, to: ada },
      delegateId: { from: null, to: bob },
    }),
  ).toEqual([
    "created the task",
    "assigned the task to Ada",
    "delegated the task to Bob",
  ]);
});

test("a new task without a holder reads as created only", () => {
  expect(
    describe({
      title: { from: null, to: "Ship it" },
      assigneeId: { from: null, to: null },
      delegateId: { from: null, to: null },
    }),
  ).toEqual(["created the task"]);
});

test("a hand-back names the assignee as the one who gets the task", () => {
  expect(
    describeChange(
      { delegateId: { from: bob, to: null } },
      { ...names, actorId: bob },
    ),
  ).toEqual(["handed the task back to the assignee"]);
});

test("a status move names both statuses", () => {
  expect(describe({ statusId: { from: todo, to: done } })).toEqual([
    "moved the task from Todo to Done",
  ]);
});

test("label changes name each added and removed label", () => {
  expect(describe({ labelIds: { from: [api], to: [web] } })).toEqual([
    "added the label Web",
    "removed the label API",
  ]);
});

test("one write that changes several fields reads as several sentences", () => {
  expect(
    describe({
      title: { from: "Old", to: "New" },
      priority: { from: 0, to: 2 },
      dueOn: { from: "2026-12-31", to: null },
    }),
  ).toEqual([
    "renamed the task to “New”",
    "set the priority to High",
    "removed the due date",
  ]);
});

test("a move to another project names the old and the new identifier", () => {
  expect(
    describe({
      projectId: { from: eng, to: ops },
      identifier: { from: "ENG-1", to: "OPS-3" },
      statusId: { from: todo, to: done },
      labelIds: { from: [api], to: [] },
    }),
  ).toEqual([
    "moved the task from ENG-1 to OPS-3",
    "moved the task from Todo to Done",
    "removed the label API",
  ]);
});

test("a move into the status of the same name reads as the move only", () => {
  expect(
    describe({
      projectId: { from: eng, to: ops },
      identifier: { from: "ENG-1", to: "OPS-3" },
      statusId: { from: todo, to: todoElsewhere },
    }),
  ).toEqual(["moved the task from ENG-1 to OPS-3"]);
});

test("archive and restore read as such", () => {
  expect(
    describe({ archivedAt: { from: null, to: "2026-12-06T09:00:00Z" } }),
  ).toEqual(["archived the task"]);
  expect(
    describe({ archivedAt: { from: "2026-12-06T09:00:00Z", to: null } }),
  ).toEqual(["restored the task"]);
});

test("project history names visible projects and keeps hidden projects anonymous", () => {
  expect(describe({ outcomeId: { from: null, to: visibleOutcome } })).toEqual([
    "added the task to project Launch",
  ]);
  expect(describe({ outcomeId: { from: visibleOutcome, to: null } })).toEqual([
    "removed the task from project Launch",
  ]);
  expect(
    describe({ outcomeId: { from: hiddenOutcome, to: visibleOutcome } }),
  ).toEqual([
    "removed the task from a project",
    "added the task to project Launch",
  ]);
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

test("a pull request reads as linked or unlinked, by its repository and number", () => {
  const url = "https://github.com/acme/web/pull/128";
  expect(describe({ pullRequest: { from: null, to: url } })).toEqual([
    "linked acme/web#128",
  ]);
  expect(describe({ pullRequest: { from: url, to: null } })).toEqual([
    "unlinked acme/web#128",
  ]);
  expect(describe({ pullRequest: { from: url, to: url } })).toEqual([
    "followed acme/web#128",
  ]);
  expect(describe({ pullRequest: { from: null, to: "elsewhere" } })).toEqual([
    "linked a pull request",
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
