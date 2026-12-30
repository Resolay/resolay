import { type StatusType, TaskId } from "@resolay/schema";
import { expect, test } from "vitest";
import { initiativeProgress } from "../src/domain/initiative-progress.ts";

const id = (n: number) =>
  TaskId.parse(`00000000-0000-7000-8000-00000000000${n}`);
const a = id(1);
const b = id(2);
const c = id(3);
const d = id(4);

function group(
  initialTaskIds: TaskId[],
  addedTaskIds: TaskId[] = [],
  excludedTaskIds: TaskId[] = [],
) {
  return { initialTaskIds, addedTaskIds, excludedTaskIds };
}

test("empty and invisible groups contribute no tasks or exclusions", () => {
  const empty = {
    initialTaskIds: [],
    addedTaskIds: [],
    excludedTaskIds: [],
    taskIds: [],
    unfinishedTaskIds: [],
    completed: 0,
    canceled: 0,
  };
  const statuses = new Map<TaskId, StatusType>([[c, "started"]]);
  expect(initiativeProgress([], statuses)).toEqual(empty);
  expect(initiativeProgress([group([a], [b], [a])], statuses)).toEqual(empty);
});

test("overlapping milestones count each task once and retain initial scope", () => {
  const statuses = new Map<TaskId, StatusType>([
    [a, "completed"],
    [b, "started"],
    [c, "canceled"],
  ]);
  const groups = [group([a, a], [b, c]), group([b], [a, c])];
  expect(initiativeProgress(groups, statuses)).toEqual({
    initialTaskIds: [a, b],
    addedTaskIds: [c],
    excludedTaskIds: [],
    taskIds: [a, b, c],
    unfinishedTaskIds: [b],
    completed: 1,
    canceled: 1,
  });
});

test("a canceled task stays in scope without counting as complete or unfinished", () => {
  const progress = initiativeProgress([group([a])], new Map([[a, "canceled"]]));
  expect(progress.taskIds).toEqual([a]);
  expect(progress.completed).toBe(0);
  expect(progress.canceled).toBe(1);
  expect(progress.unfinishedTaskIds).toEqual([]);
});

test("reopened work appears alongside every other unfinished status", () => {
  const groups = [group([a, b], [c, d])];
  const statuses = new Map<TaskId, StatusType>([
    [a, "completed"],
    [b, "triage"],
    [c, "backlog"],
    [d, "unstarted"],
  ]);
  const before = initiativeProgress(groups, statuses);
  expect(before.completed).toBe(1);
  expect(before.unfinishedTaskIds).toEqual([b, c, d]);
  statuses.set(a, "started");
  const reopened = initiativeProgress(groups, statuses);
  expect(reopened.completed).toBe(0);
  expect(reopened.unfinishedTaskIds).toEqual([a, b, c, d]);
});

test("exclusions remove tasks only from groups that exclude them", () => {
  const statuses = new Map<TaskId, StatusType>([
    [a, "completed"],
    [b, "started"],
    [c, "canceled"],
  ]);
  const groups = [group([a, b], [c], [a, b, c]), group([], [b])];
  expect(initiativeProgress(groups, statuses)).toEqual({
    initialTaskIds: [a, b],
    addedTaskIds: [c],
    excludedTaskIds: [a, c],
    taskIds: [b],
    unfinishedTaskIds: [b],
    completed: 0,
    canceled: 0,
  });
});

test("re-adding a removed requirement preserves its original membership", () => {
  const statuses = new Map<TaskId, StatusType>([[a, "started"]]);
  const removed = initiativeProgress([group([a], [], [a])], statuses);
  expect(removed.initialTaskIds).toEqual([a]);
  expect(removed.excludedTaskIds).toEqual([a]);
  expect(removed.taskIds).toEqual([]);
  expect(removed.unfinishedTaskIds).toEqual([]);
  const restored = initiativeProgress([group([a], [a])], statuses);
  expect(restored.initialTaskIds).toEqual([a]);
  expect(restored.addedTaskIds).toEqual([]);
  expect(restored.excludedTaskIds).toEqual([]);
  expect(restored.taskIds).toEqual([a]);
  expect(restored.unfinishedTaskIds).toEqual([a]);
});
