import { ActorId, LabelId, StatusId, TaskChanges } from "@resolay/schema";
import { expect, test } from "vitest";
import { describeChange, type Names } from "./changes.ts";

const ada = ActorId.parse("0190f6a0-0000-7000-8000-00000000000a");
const bob = ActorId.parse("0190f6a0-0000-7000-8000-00000000000b");
const todo = StatusId.parse("0190f6a0-0000-7000-8000-000000000501");
const done = StatusId.parse("0190f6a0-0000-7000-8000-000000000502");
const api = LabelId.parse("0190f6a0-0000-7000-8000-000000000601");
const web = LabelId.parse("0190f6a0-0000-7000-8000-000000000602");

const display = new Map<string, string>([
  [ada, "Ada"],
  [bob, "Bob"],
  [todo, "Todo"],
  [done, "Done"],
  [api, "API"],
  [web, "Web"],
]);
const name = (id: string) => display.get(id) ?? "?";
const names: Names = { actor: name, status: name, label: name };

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
  expect(describe({ delegateId: { from: bob, to: null } })).toEqual([
    "handed the task back to the assignee",
  ]);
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
