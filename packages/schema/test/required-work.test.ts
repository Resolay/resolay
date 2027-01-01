import { expect, test } from "vitest";
import {
  RequiredWorkCounts,
  RequiredWorkPage,
  RequiredWorkQuery,
  RequiredWorkTask,
} from "../src/required-work.ts";

const id = "01990000-0000-7000-8000-000000000001";
const counts = {
  initial: 4,
  added: 3,
  excluded: 1,
  required: 6,
  eligible: 4,
  needsReview: 2,
  completed: 1,
  remaining: 2,
  canceled: 1,
};
const task = {
  id,
  identifier: "ENG-1",
  title: "Prepare",
  statusId: id,
  assigneeId: null,
  delegateId: null,
  teamId: id,
  outcomeId: id,
  statusType: "started",
  origin: "initial",
  included: true,
  reviewReasons: [],
};
const result = {
  data: [task],
  nextCursor: null,
  notice: "Only work visible to you is counted.",
  counts,
  completion: 1 / 3,
};

test("counts without Eligible and Needs review are refused", () => {
  const { eligible, needsReview, ...seven } = counts;
  expect(RequiredWorkCounts.safeParse(seven).success).toBe(false);
  expect(RequiredWorkCounts.safeParse({ ...seven, eligible }).success).toBe(
    false,
  );
  expect(RequiredWorkCounts.safeParse({ ...seven, needsReview }).success).toBe(
    false,
  );
  expect(RequiredWorkCounts.parse(counts)).toEqual(counts);
});

test.each([
  ["required work that left the plan", { initial: 5 }],
  ["a task counted once for each review reason", { needsReview: 3 }],
  ["canceled work missing from Eligible", { canceled: 0 }],
  ["a negative count", { added: -1, required: 2, needsReview: -2 }],
])("counts refuse %s", (_, change) => {
  expect(RequiredWorkCounts.safeParse({ ...counts, ...change }).success).toBe(
    false,
  );
});

test("work that all needs review stays required and has no completion", () => {
  const moved = {
    ...result,
    counts: {
      ...counts,
      ...{ initial: 2, added: 0, excluded: 0, required: 2, eligible: 0 },
      ...{ completed: 0, remaining: 0, canceled: 0 },
    },
  };
  expect(
    RequiredWorkPage.safeParse({ ...moved, completion: null }).success,
  ).toBe(true);
  expect(RequiredWorkPage.safeParse({ ...moved, completion: 0 }).success).toBe(
    false,
  );
});

test("a filter without matches keeps the counts and completion of the whole plan", () => {
  const empty = { ...result, data: [] };
  expect(RequiredWorkPage.parse(empty)).toEqual(empty);
  expect(
    RequiredWorkPage.safeParse({ ...empty, completion: null }).success,
  ).toBe(false);
});

test.each([
  [true, { statusType: "completed" }],
  [true, { statusType: "canceled", reviewReasons: ["outsideScope"] }],
  [true, { outcomeId: null, reviewReasons: ["outsideScope"] }],
  [true, { reviewReasons: ["outsideScope", "archivedUnfinished"] }],
  [true, { included: false }],
  [false, { reviewReasons: ["archivedUnfinished", "outsideScope"] }],
  [false, { reviewReasons: ["outsideScope", "outsideScope"] }],
  [false, { statusType: "completed", reviewReasons: ["archivedUnfinished"] }],
  [false, { included: false, reviewReasons: ["outsideScope"] }],
  [false, { teamId: null }],
  [false, { outcomeId: undefined }],
])("a task is accepted: %s for %j", (accepted, change) => {
  expect(RequiredWorkTask.safeParse({ ...task, ...change }).success).toBe(
    accepted,
  );
});

test("a task leaves out its earlier placement and the decision behind it", () => {
  const decided = { ...task, previousOutcomeId: id, decidedById: id };
  expect(RequiredWorkTask.parse(decided)).toEqual(task);
});

test("a query defaults to Required and takes a Team and a Project together", () => {
  expect(RequiredWorkQuery.parse({})).toEqual({
    bucket: "required",
    limit: 50,
  });
  const query = { bucket: "needsReview", teamId: id, outcomeId: id };
  expect(RequiredWorkQuery.parse({ ...query, limit: "200" })).toEqual({
    ...query,
    limit: 200,
  });
  expect(RequiredWorkQuery.safeParse({ limit: 201 }).success).toBe(false);
  expect(RequiredWorkQuery.safeParse({ bucket: "done" }).success).toBe(false);
});
