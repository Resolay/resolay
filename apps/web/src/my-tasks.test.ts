import {
  ActorId,
  Project,
  ProjectId,
  Status,
  type StatusType,
  Task,
} from "@resolay/schema";
import { expect, test } from "vitest";
import { groupMyTasks, projectKeysOf } from "./my-tasks.ts";

const me = ActorId.parse("0190f6a0-0000-7000-8000-00000000000a");
const teammate = ActorId.parse("0190f6a0-0000-7000-8000-00000000000b");
const engineering = ProjectId.parse("0190f6a0-0000-7000-8000-0000000000e1");
const operations = ProjectId.parse("0190f6a0-0000-7000-8000-0000000000e2");
const at = "2026-12-06T10:00:00.000Z";

function status(n: number, type: StatusType, name: string): Status {
  return Status.parse({
    id: `0190f6a0-0000-7000-8000-0000000005${String(n).padStart(2, "0")}`,
    projectId: engineering,
    name,
    type,
    color: "#5e6ad2",
    position: n,
  });
}

const backlog = status(0, "backlog", "Backlog");
const todo = status(1, "unstarted", "Todo");
const inProgress = status(2, "started", "In Progress");
const review = status(3, "started", "In Review");

function task(
  n: number,
  on: Status,
  holding: { assigneeId: ActorId | null; delegateId: ActorId | null },
): Task {
  return Task.parse({
    id: `0190f6a0-0000-7000-8000-0000000007${String(n).padStart(2, "0")}`,
    identifier: `ENG-${n}`,
    projectId: on.projectId,
    number: n,
    title: `Task ${n}`,
    description: "",
    statusId: on.id,
    priority: 0,
    ...holding,
    parentId: null,
    labelIds: [],
    dueOn: null,
    holderId: holding.delegateId ?? holding.assigneeId,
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
    version: 1,
    createdAt: at,
    updatedAt: at,
    completedAt: null,
    canceledAt: null,
    archivedAt: null,
  });
}

const mine = { assigneeId: me, delegateId: null };
const handedToMe = { assigneeId: teammate, delegateId: me };

test("groups held tasks by status type, work in progress first, keeping the server's order inside a group", () => {
  const tasks = [
    task(1, backlog, mine),
    task(2, review, handedToMe),
    task(3, todo, mine),
    task(4, inProgress, mine),
  ];

  const groups = groupMyTasks(tasks, [backlog, todo, inProgress, review], me);

  expect(
    groups.map((group) => ({
      label: group.label,
      rows: group.rows.map((row) => [
        row.task.identifier,
        row.status?.name,
        row.role,
      ]),
    })),
  ).toEqual([
    {
      label: "In progress",
      rows: [
        ["ENG-2", "In Review", "delegate"],
        ["ENG-4", "In Progress", "assignee"],
      ],
    },
    { label: "Todo", rows: [["ENG-3", "Todo", "assignee"]] },
    { label: "Backlog", rows: [["ENG-1", "Backlog", "assignee"]] },
  ]);
});

test("a task whose status is not loaded still shows, in its own group", () => {
  const groups = groupMyTasks([task(5, todo, mine)], [], me);
  expect(groups).toMatchObject([
    { label: "Other", rows: [{ status: null, role: "assignee" }] },
  ]);
});

test("nothing held means no groups", () => {
  expect(groupMyTasks([], [todo], me)).toEqual([]);
});

test("statuses are needed only for the projects of held tasks", () => {
  const project = (id: ProjectId, key: string) =>
    Project.parse({
      id,
      key,
      name: key,
      agentGuidance: null,
      createdAt: at,
      myRole: "member",
    });
  expect(
    projectKeysOf(
      [task(1, todo, mine)],
      [project(engineering, "ENG"), project(operations, "OPS")],
    ),
  ).toEqual(["ENG"]);
});
