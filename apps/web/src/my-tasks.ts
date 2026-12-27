import type {
  listTasksRoute,
  Project,
  ProjectKey,
  Task,
  TeamViewType,
  ViewType,
} from "@resolay/schema";
import type { RequestOptions } from "@resolay/sdk";
import { type Display, sortOf } from "./display-options.ts";

export type MyTasksTab = "assigned" | "created" | "subscribed" | "activity";

export type MyTasksView =
  | "holder"
  | "assigneeOrDelegate"
  | "created"
  | "subscribed"
  | "activity";

export type TaskListRequest = NonNullable<
  RequestOptions<typeof listTasksRoute>["query"]
>;

type TaskListFilter = Omit<TaskListRequest, "open" | "sort" | "limit">;

type ViewSpec = {
  viewType: Exclude<ViewType, TeamViewType>;
  filters: readonly [TaskListFilter, ...TaskListFilter[]];
  empty: { title: string; body: string };
};

export const myTasksViews: Record<MyTasksView, ViewSpec> = {
  holder: {
    viewType: "myTasks",
    filters: [{ assignee: "me" }, { delegate: "me" }],
    empty: {
      title: "No open tasks you hold",
      body: "Open tasks that are with you now show up here.",
    },
  },
  assigneeOrDelegate: {
    viewType: "myTasks",
    filters: [{ assignee: "me" }, { delegate: "me" }],
    empty: {
      title: "No open tasks assigned or delegated to you",
      body: "Open tasks where you're the assignee or the delegate show up here.",
    },
  },
  created: {
    viewType: "myTasksCreatedByMe",
    filters: [{ creator: "me" }],
    empty: {
      title: "No tasks you created",
      body: "Tasks you create show up here, newest first.",
    },
  },
  subscribed: {
    viewType: "myTasksSubscribedTo",
    filters: [{ subscriber: "me" }],
    empty: {
      title: "No open tasks you're subscribed to",
      body: "Open tasks you subscribe to show up here.",
    },
  },
  activity: {
    viewType: "myTasksActivity",
    filters: [{ activity: "me" }],
    empty: {
      title: "No activity of yours yet",
      body: "Tasks you create, change or comment on show up here, and tasks assigned or delegated to you whose status changes.",
    },
  },
};

export function myTasksRequests(
  view: MyTasksView,
  { showCompletedTasks, viewOrdering, orderByRecentlyFinished }: Display,
): TaskListRequest[] {
  return myTasksViews[view].filters.map((filter) => ({
    ...filter,
    ...(showCompletedTasks === "none" && !orderByRecentlyFinished
      ? { open: "true" }
      : {}),
    sort: sortOf[viewOrdering],
  }));
}

export const myTasksTabs: readonly {
  tab: MyTasksTab;
  label: string;
  path: `/my-tasks/${MyTasksTab}`;
}[] = [
  { tab: "assigned", label: "Assigned", path: "/my-tasks/assigned" },
  { tab: "created", label: "Created", path: "/my-tasks/created" },
  { tab: "subscribed", label: "Subscribed", path: "/my-tasks/subscribed" },
  { tab: "activity", label: "Activity", path: "/my-tasks/activity" },
];

export type AssignedSearch = { holder?: "me" };

export function assignedView({
  holder,
}: AssignedSearch): "holder" | "assigneeOrDelegate" {
  return holder === "me" ? "holder" : "assigneeOrDelegate";
}

export function projectKeysOf(
  tasks: readonly Task[],
  projects: readonly Project[],
): ProjectKey[] {
  const listed = new Set(tasks.map((task) => task.projectId));
  return projects
    .filter((project) => listed.has(project.id))
    .map((project) => project.key);
}
