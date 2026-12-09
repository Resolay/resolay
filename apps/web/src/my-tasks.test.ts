import {
  ActorId,
  ListedTask,
  Project,
  ProjectId,
  Status,
  type StatusType,
} from "@resolay/schema";
import { expect, test } from "vitest";
import {
  groupMyTasks,
  holdingRole,
  mergeByPriority,
  myTaskRows,
  projectKeysOf,
} from "./my-tasks.ts";

const me = ActorId.parse("0190f6a0-0000-7000-8000-00000000000a");
const teammate = ActorId.parse("0190f6a0-0000-7000-8000-00000000000b");
const engineering = ProjectId.parse("0190f6a0-0000-7000-8000-0000000000e1");
const operations = ProjectId.parse("0190f6a0-0000-7000-8000-0000000000e2");
const at = "2026-12-06T10:00:00.000Z";
const utcDay = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeZone: "UTC",
});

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
  listed: { priority?: number; myActivityAt?: string } = {},
): ListedTask {
  return ListedTask.parse({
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
    ...listed,
  });
}

const mine = { assigneeId: me, delegateId: null };
const handedToMe = { assigneeId: teammate, delegateId: me };
const handedOn = { assigneeId: me, delegateId: teammate };
const theirs = { assigneeId: teammate, delegateId: null };

test("groups tasks by status type, work in progress first, keeping the server's order inside a group", () => {
  const tasks = [
    task(1, backlog, mine),
    task(2, review, handedToMe),
    task(3, todo, mine),
    task(4, inProgress, mine),
  ];

  const groups = groupMyTasks(
    myTaskRows(tasks, [backlog, todo, inProgress, review], me),
    "statusType",
    utcDay,
  );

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
  const groups = groupMyTasks(
    myTaskRows([task(5, todo, mine)], [], me),
    "statusType",
    utcDay,
  );
  expect(groups).toMatchObject([
    { label: "Other", rows: [{ status: null, role: "assignee" }] },
  ]);
});

test("with no tasks there are no groups under any grouping, so the tab shows its empty state", () => {
  for (const grouping of ["statusType", "activityDate", "none"] as const) {
    expect(groupMyTasks([], grouping, utcDay)).toEqual([]);
  }
});

test("without grouping, the tasks form one list with no heading, in the server's order", () => {
  const groups = groupMyTasks(
    myTaskRows([task(2, todo, theirs), task(1, backlog, mine)], [], me),
    "none",
    utcDay,
  );
  expect(
    groups.map((group) => ({
      label: group.label,
      rows: group.rows.map((row) => row.task.identifier),
    })),
  ).toEqual([{ label: null, rows: ["ENG-2", "ENG-1"] }]);
});

test("Activity groups tasks under the calendar day of the person's latest action in their time zone, newest day first, keeping the server's order", () => {
  const tokyoDay = new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeZone: "Asia/Tokyo",
  });
  const tasks = [
    task(3, todo, theirs, { myActivityAt: "2026-12-07T02:00:00.000Z" }),
    task(2, todo, theirs, { myActivityAt: "2026-12-06T16:30:00.000Z" }),
    task(1, todo, mine, { myActivityAt: "2026-12-06T10:00:00.000Z" }),
  ];

  const groups = groupMyTasks(
    myTaskRows(tasks, [], me),
    "activityDate",
    tokyoDay,
  );

  expect(
    groups.map((group) => ({
      label: group.label,
      rows: group.rows.map((row) => row.task.identifier),
    })),
  ).toEqual([
    { label: "Dec 7, 2026", rows: ["ENG-3", "ENG-2"] },
    { label: "Dec 6, 2026", rows: ["ENG-1"] },
  ]);
});

test("the assignee and delegate lists merge into one list without repeats, urgent first and no priority last, ties by task ID as the server sorts", () => {
  const assigned = [
    task(4, todo, mine, { priority: 1 }),
    task(1, todo, mine, { priority: 3 }),
    task(2, todo, mine),
  ];
  const delegated = [
    task(3, todo, handedToMe, { priority: 1 }),
    task(4, todo, mine, { priority: 1 }),
    task(5, todo, handedToMe, { priority: 4 }),
  ];

  expect(
    mergeByPriority([assigned, delegated]).map((merged) => merged.identifier),
  ).toEqual(["ENG-3", "ENG-4", "ENG-1", "ENG-5", "ENG-2"]);
});

test.each([
  ["assignee", "the viewer is the assignee", mine],
  ["delegate", "the viewer is the delegate", handedToMe],
  [
    "assignee",
    "the viewer is the assignee and someone else the delegate",
    handedOn,
  ],
] as const)("the viewer is shown as the %s when %s", (role, _, holding) => {
  expect(holdingRole(task(1, todo, holding), me)).toBe(role);
});

test("a viewer who is neither the assignee nor the delegate of a task, such as its creator, is shown with no role", () => {
  expect(holdingRole(task(1, todo, theirs), me)).toBeNull();
});

test("statuses are needed only for the projects of listed tasks", () => {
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
