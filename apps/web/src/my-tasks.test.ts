import { ListedTask, Project, ProjectId } from "@resolay/schema";
import { expect, test } from "vitest";
import { displayViews } from "./display-options.ts";
import { myTasksRequests, myTasksViews, projectKeysOf } from "./my-tasks.ts";

const engineering = ProjectId.parse("0190f6a0-0000-7000-8000-0000000000e1");
const operations = ProjectId.parse("0190f6a0-0000-7000-8000-0000000000e2");
const at = "2026-12-06T10:00:00.000Z";
const me = "0190f6a0-0000-7000-8000-00000000000a";

test.each([
  [
    "holder",
    [
      { assignee: "me", open: "true", sort: "priority" },
      { delegate: "me", open: "true", sort: "priority" },
    ],
  ],
  [
    "assigneeOrDelegate",
    [
      { assignee: "me", open: "true", sort: "priority" },
      { delegate: "me", open: "true", sort: "priority" },
    ],
  ],
  ["created", [{ creator: "me", sort: "-createdAt" }]],
  ["subscribed", [{ subscriber: "me", open: "true", sort: "priority" }]],
  ["activity", [{ activity: "me", sort: "-myActivityAt" }]],
] as const)(
  "with its built-in options, the %s list asks for %j",
  (view, requests) => {
    const { builtIn } = displayViews[myTasksViews[view].viewType];
    expect(myTasksRequests(view, builtIn)).toEqual(requests);
  },
);

test("showing completed tasks drops the open filter, and the ordering picks the sort", () => {
  const { builtIn } = displayViews.myTasks;
  expect(
    myTasksRequests("holder", {
      ...builtIn,
      showCompletedTasks: "all",
      viewOrdering: "dateUpdated",
    }),
  ).toEqual([
    { assignee: "me", sort: "-updatedAt" },
    { delegate: "me", sort: "-updatedAt" },
  ]);
});

test("statuses are needed only for the projects of listed tasks", () => {
  const project = (id: ProjectId, key: string) =>
    Project.parse({
      id,
      key,
      name: key,
      agentGuidance: null,
      createdAt: at,
      visibility: "private",
      myRole: "member",
    });
  const task = ListedTask.parse({
    id: "0190f6a0-0000-7000-8000-000000000701",
    identifier: "ENG-1",
    projectId: engineering,
    number: 1,
    title: "Task 1",
    description: "",
    statusId: "0190f6a0-0000-7000-8000-000000000501",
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
    version: 1,
    createdAt: at,
    updatedAt: at,
    completedAt: null,
    canceledAt: null,
    archivedAt: null,
  });
  expect(
    projectKeysOf(
      [task],
      [project(engineering, "ENG"), project(operations, "OPS")],
    ),
  ).toEqual(["ENG"]);
});
