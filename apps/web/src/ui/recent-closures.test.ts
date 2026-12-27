import {
  ActorId,
  ListedTask,
  ProjectId,
  type TaskListPage,
} from "@resolay/schema";
import { expect, test } from "vitest";
import { nextClosuresCursor, recentClosures } from "./recent-closures.tsx";

const me = ActorId.parse("0190f6a0-0000-7000-8000-00000000000a");
const team = ProjectId.parse("0190f6a0-0000-7000-8000-0000000000e1");
const statusId = "0190f6a0-0000-7000-8000-000000000504";
const createdAt = "2026-12-25T10:00:00.000Z";

function closedTask(
  n: number,
  closed: { completedAt?: string | null; canceledAt?: string | null },
): ListedTask {
  return ListedTask.parse({
    id: `0190f6a0-0000-7000-8000-0000000007${String(n).padStart(2, "0")}`,
    identifier: `ENG-${n}`,
    projectId: team,
    number: n,
    title: `Task ${n}`,
    description: "",
    statusId,
    priority: 0,
    assigneeId: me,
    delegateId: null,
    parentId: null,
    labelIds: [],
    dueOn: null,
    holderId: me,
    creatorId: me,
    isBlocked: false,
    childCounts: {
      triage: 0,
      backlog: 0,
      unstarted: 0,
      started: 0,
      completed: 0,
      canceled: 0,
    },
    pullRequestCount: 0,
    pullRequestState: null,
    statusSince: createdAt,
    holderSince: createdAt,
    isWaiting: false,
    version: 1,
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
    completedAt: closed.completedAt ?? null,
    canceledAt: closed.canceledAt ?? null,
  });
}

const pageOf = (
  data: ListedTask[],
  nextCursor: string | null = null,
): TaskListPage => ({ data, nextCursor });

test("keeps a tie across two pages in descending id order and deduplicates", () => {
  const start = Date.parse("2026-12-26T12:00:00.000Z");
  const tie = "2026-12-27T11:00:00.000Z";
  const page1 = pageOf(
    [closedTask(12, { completedAt: tie }), closedTask(11, { canceledAt: tie })],
    "cursor-2",
  );
  const page2 = pageOf([
    closedTask(11, { canceledAt: tie }),
    closedTask(10, { completedAt: tie }),
  ]);
  expect(
    recentClosures([page1, page2], start).map((task) => task.identifier),
  ).toEqual(["ENG-12", "ENG-11", "ENG-10"]);
});

test("keeps a row exactly at the start and drops anything older", () => {
  const start = Date.parse("2026-12-26T12:00:00.000Z");
  const exact = closedTask(2, { completedAt: "2026-12-26T12:00:00.000Z" });
  const older = closedTask(1, { canceledAt: "2026-12-26T11:59:59.999Z" });
  const page = pageOf([exact, older], "cursor-2");
  expect(recentClosures([page], start).map((t) => t.identifier)).toEqual([
    "ENG-2",
  ]);
  expect(nextClosuresCursor(page, start)).toBeUndefined();
});

test("continues paging only while a cursor exists and no row is older than start", () => {
  const start = Date.parse("2026-12-26T12:00:00.000Z");
  const inRange = closedTask(3, { completedAt: "2026-12-26T12:00:00.000Z" });
  expect(nextClosuresCursor(pageOf([inRange], "cursor-2"), start)).toBe(
    "cursor-2",
  );
  expect(nextClosuresCursor(pageOf([inRange], null), start)).toBeUndefined();
});
