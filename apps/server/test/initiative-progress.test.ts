import { type StatusType, TaskId } from "@resolay/schema";
import { expect, test } from "vitest";
import { initiativeProgress } from "../src/domain/initiative-progress.ts";

const id = (n: number) =>
  TaskId.parse(`00000000-0000-7000-8000-00000000000${n}`);
const a = id(1);
const b = id(2);
const c = id(3);
const d = id(4);

function scope(
  initialTaskIds: TaskId[],
  addedTaskIds: TaskId[] = [],
  excludedTaskIds: TaskId[] = [],
) {
  return { initialTaskIds, addedTaskIds, excludedTaskIds };
}

test("empty and hidden scopes have no progress or visible membership", () => {
  const empty = {
    initialTaskIds: [],
    addedTaskIds: [],
    excludedTaskIds: [],
    taskIds: [],
    unfinishedTaskIds: [],
    canceledTaskIds: [],
    completed: 0,
    progress: null,
  };
  const statuses = new Map<TaskId, StatusType>([[c, "completed"]]);
  expect(initiativeProgress(scope([]), statuses)).toEqual(empty);
  expect(initiativeProgress(scope([a], [b], [a]), statuses)).toEqual(empty);
});

test("each scope counts its own visible members once and preserves initial origin", () => {
  const statuses = new Map<TaskId, StatusType>([
    [a, "completed"],
    [b, "started"],
    [c, "canceled"],
    [d, "completed"],
  ]);
  const initiative = scope([a, a], [b, a, c, b, c]);
  expect(initiativeProgress(initiative, statuses)).toEqual({
    initialTaskIds: [a],
    addedTaskIds: [b, c],
    excludedTaskIds: [],
    taskIds: [a, b, c],
    unfinishedTaskIds: [b],
    canceledTaskIds: [c],
    completed: 1,
    progress: 0.5,
  });
  const milestone = initiativeProgress(scope([d]), statuses);
  expect(milestone.taskIds).toEqual([d]);
  expect(milestone.progress).toBe(1);
});

test("canceled work has no denominator until it reopens", () => {
  const membership = scope([a]);
  const statuses = new Map<TaskId, StatusType>([[a, "canceled"]]);
  const canceled = initiativeProgress(membership, statuses);
  expect(canceled.taskIds).toEqual([a]);
  expect(canceled.completed).toBe(0);
  expect(canceled.canceledTaskIds).toEqual([a]);
  expect(canceled.unfinishedTaskIds).toEqual([]);
  expect(canceled.progress).toBeNull();
  statuses.set(a, "started");
  const reopened = initiativeProgress(membership, statuses);
  expect(reopened.canceledTaskIds).toEqual([]);
  expect(reopened.unfinishedTaskIds).toEqual([a]);
  expect(reopened.progress).toBe(0);
});

test("completed and canceled tasks together give full progress", () => {
  const statuses = new Map<TaskId, StatusType>([
    [a, "completed"],
    [b, "canceled"],
  ]);
  const result = initiativeProgress(scope([a, b]), statuses);
  expect(result.completed).toBe(1);
  expect(result.canceledTaskIds).toEqual([b]);
  expect(result.unfinishedTaskIds).toEqual([]);
  expect(result.progress).toBe(1);
});

test("reopened work appears alongside every other unfinished status", () => {
  const membership = scope([a, b], [c, d]);
  const statuses = new Map<TaskId, StatusType>([
    [a, "completed"],
    [b, "triage"],
    [c, "backlog"],
    [d, "unstarted"],
  ]);
  const before = initiativeProgress(membership, statuses);
  expect(before.completed).toBe(1);
  expect(before.unfinishedTaskIds).toEqual([b, c, d]);
  expect(before.progress).toBe(0.25);
  statuses.set(a, "started");
  const reopened = initiativeProgress(membership, statuses);
  expect(reopened.completed).toBe(0);
  expect(reopened.unfinishedTaskIds).toEqual([a, b, c, d]);
  expect(reopened.progress).toBe(0);
});

test("explicit exclusions preserve origin and restoration counts a requirement once", () => {
  const statuses = new Map<TaskId, StatusType>([
    [a, "completed"],
    [b, "started"],
    [c, "canceled"],
    [d, "started"],
  ]);
  const removed = scope([a, b], [c], [a, a, b, c, d]);
  expect(initiativeProgress(removed, statuses)).toEqual({
    initialTaskIds: [a, b],
    addedTaskIds: [c],
    excludedTaskIds: [a, b, c],
    taskIds: [],
    unfinishedTaskIds: [],
    canceledTaskIds: [],
    completed: 0,
    progress: null,
  });
  const restored = initiativeProgress(scope([a, b], [a, c], [b, c]), statuses);
  expect(restored.initialTaskIds).toEqual([a, b]);
  expect(restored.addedTaskIds).toEqual([c]);
  expect(restored.excludedTaskIds).toEqual([b, c]);
  expect(restored.taskIds).toEqual([a]);
  expect(restored.completed).toBe(1);
  expect(restored.progress).toBe(1);
});
