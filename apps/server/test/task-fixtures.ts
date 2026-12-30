import {
  Comment,
  type Event,
  EventsPage,
  ListedTask,
  Notification,
  type ProblemSlug,
  ProjectId,
  page,
  problemStatus,
  problemType,
  Status,
  type StatusType,
  Task,
  type TaskChange,
  TaskWriteResult,
} from "@resolay/schema";
import { expect } from "vitest";
import { database } from "../src/db/client.ts";
import {
  newEvent,
  systemActor,
  transactWithEvents,
} from "../src/events/log.ts";
import { type Credentials, type Sent, send } from "./client.ts";
import { addUser, createProject, type Workspace } from "./fixtures.ts";

export async function person(
  workspace: Workspace,
  handle: string,
): Promise<{ credentials: Credentials; id: string }> {
  return addUser(workspace, handle, "member", `${handle}@example.test`);
}

export function postTask(
  workspace: Workspace,
  as: Credentials,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<Sent> {
  return send(workspace.app, "POST", "/api/v1/tasks", { as, body, headers });
}

export function patchTask(
  workspace: Workspace,
  as: Credentials,
  ref: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<Sent> {
  return send(workspace.app, "PATCH", `/api/v1/tasks/${ref}`, {
    as,
    body,
    headers,
  });
}

export function taskAction(
  workspace: Workspace,
  as: Credentials,
  ref: string,
  action: "archive" | "restore",
  headers: Record<string, string> = {},
): Promise<Sent> {
  return send(workspace.app, "POST", `/api/v1/tasks/${ref}/${action}`, {
    as,
    headers,
  });
}

export function link(
  workspace: Workspace,
  as: Credentials,
  blocked: string,
  blocker: string,
  headers: Record<string, string> = {},
): Promise<Sent> {
  return send(workspace.app, "POST", `/api/v1/tasks/${blocked}/dependencies`, {
    as,
    body: { blockerId: blocker },
    headers,
  });
}

export function unlink(
  workspace: Workspace,
  as: Credentials,
  blocked: string,
  blocker: string,
): Promise<Sent> {
  return send(
    workspace.app,
    "DELETE",
    `/api/v1/tasks/${blocked}/dependencies/${blocker}`,
    { as },
  );
}

export function written(sent: Sent, status = 200): TaskWriteResult {
  expect(sent.status, JSON.stringify(sent.body)).toBe(status);
  return TaskWriteResult.parse(sent.body);
}

export const inEvents = ({
  pullRequestState,
  statusSince,
  holderSince,
  isWaiting,
  ...task
}: Partial<Task> = {}) => task;

export function refused(
  sent: Sent,
  slug: ProblemSlug,
): Record<string, unknown> {
  expect(
    [sent.status, (sent.body as { type?: unknown } | null)?.type],
    JSON.stringify(sent.body),
  ).toEqual([problemStatus(slug), problemType(slug)]);
  return sent.body as Record<string, unknown>;
}

export async function newTask(
  workspace: Workspace,
  as: Credentials,
  body: Record<string, unknown>,
): Promise<Task> {
  return written(await postTask(workspace, as, body), 201).task;
}

export async function act(
  workspace: Workspace,
  as: Credentials,
  method: string,
  path: string,
  body?: unknown,
): Promise<void> {
  const sent = await send(workspace.app, method, path, {
    as,
    ...(body === undefined ? {} : { body }),
  });
  expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
}

export async function commentOn(
  workspace: Workspace,
  as: Credentials,
  ref: string,
  body: string,
): Promise<Comment> {
  const sent = await send(
    workspace.app,
    "POST",
    `/api/v1/tasks/${ref}/comments`,
    { as, body: { body } },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return Comment.parse(sent.body);
}

export const textChanges = [
  ["a deleted assignment note", "assigneeId", null],
  ["an edited assignment note", "assigneeId", "Now this"],
  ["a deleted delegation note", "delegateId", null],
  ["an edited delegation note", "delegateId", "Now this"],
  ["a deleted comment", "comment", null],
  ["an edited comment", "comment", "Now this"],
] as const;

export async function writeText(
  workspace: Workspace,
  as: Credentials,
  task: Task,
  readerId: string,
  on: (typeof textChanges)[number][1],
  text: string,
): Promise<(changed: string | null) => Promise<void>> {
  const { id } =
    on === "comment"
      ? await commentOn(workspace, as, task.id, text)
      : await noteOf(workspace, as, task.id, {
          [on]: readerId,
          handoffNote: text,
        });
  const path = `/api/v1/comments/${id}`;
  return (changed) =>
    changed === null
      ? act(workspace, as, "DELETE", path)
      : act(workspace, as, "PATCH", path, { body: changed });
}

async function noteOf(
  workspace: Workspace,
  as: Credentials,
  ref: string,
  handOff: Record<string, string>,
): Promise<Comment> {
  const { change } = written(await patchTask(workspace, as, ref, handOff));
  if (!change?.handoff) throw new Error("The write has no hand-off note");
  return change.handoff;
}

export async function inboxOf(
  workspace: Workspace,
  as: Credentials,
): Promise<Notification[]> {
  const sent = await send(
    workspace.app,
    "GET",
    "/api/v1/notifications?includeSnoozed=true",
    { as },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return page(Notification).parse(sent.body).data;
}

export async function readTask(
  workspace: Workspace,
  as: Credentials,
  ref: string,
): Promise<Task> {
  const sent = await send(workspace.app, "GET", `/api/v1/tasks/${ref}`, {
    as,
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return Task.parse(sent.body);
}

export async function listTasks(
  workspace: Workspace,
  as: Credentials,
  query = "",
): Promise<{ data: ListedTask[]; nextCursor: string | null }> {
  const sent = await send(workspace.app, "GET", `/api/v1/tasks?${query}`, {
    as,
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  const body = sent.body as { data: unknown[]; nextCursor: string | null };
  return {
    data: body.data.map((row) => ListedTask.parse(row)),
    nextCursor: body.nextCursor,
  };
}

export async function dependencyNeighbors(
  workspace: Workspace,
  as: Credentials,
  ref: string,
): Promise<{ blockers: string[]; blocking: string[] }> {
  const identifiers = async (query: string) =>
    (await listTasks(workspace, as, query)).data
      .map((row) => row.identifier)
      .sort();
  return {
    blockers: await identifiers(`blocks=${ref}`),
    blocking: await identifiers(`blockedBy=${ref}`),
  };
}

export async function projectStatuses(
  workspace: Workspace,
  key: string,
  as = workspace.admin,
): Promise<Status[]> {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/projects/${key}/statuses`,
    { as },
  );
  expect(sent.status).toBe(200);
  return (sent.body as { data: unknown[] }).data
    .map((row) => Status.parse(row))
    .sort((a, b) => a.position - b.position);
}

export async function statusIdOf(
  workspace: Workspace,
  key: string,
  type: StatusType,
  as = workspace.admin,
): Promise<string> {
  const statuses = await projectStatuses(workspace, key, as);
  const found = statuses.find((status) => status.type === type);
  if (!found) throw new Error(`${key} has no ${type} status`);
  return found.id;
}

export async function addStatus(
  workspace: Workspace,
  key: string,
  name: string,
  type: StatusType,
  as: Credentials = workspace.admin,
): Promise<Status> {
  const sent = await send(
    workspace.app,
    "POST",
    `/api/v1/projects/${key}/statuses`,
    { as, body: { name, type, color: "#f2994a" } },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return Status.parse(sent.body);
}

export const noChildren = {
  triage: 0,
  backlog: 0,
  unstarted: 0,
  started: 0,
  completed: 0,
  canceled: 0,
};

export type TestProject = {
  id: string;
  key: string;
  statuses: { started: string; done: string; canceled: string };
};

export async function projectWithStatuses(
  workspace: Workspace,
  as: Credentials,
  key: string,
): Promise<TestProject> {
  const created = await createProject(workspace, as, key);
  return {
    id: created.id,
    key,
    statuses: {
      started: await statusIdOf(workspace, key, "started", as),
      done: await statusIdOf(workspace, key, "completed", as),
      canceled: await statusIdOf(workspace, key, "canceled", as),
    },
  };
}

export async function oneNotificationPerCategory({
  workspace,
  project,
  ada,
  bob,
}: {
  workspace: Workspace;
  project: TestProject;
  ada: { credentials: Credentials };
  bob: { id: string; credentials: Credentials };
}): Promise<void> {
  await newTask(workspace, ada.credentials, {
    projectId: project.id,
    title: "Alpha",
    assigneeId: bob.id,
  });
  await newTask(workspace, ada.credentials, {
    projectId: project.id,
    title: "Beta",
    description: "Over to @bob",
  });
  const gamma = await newTask(workspace, bob.credentials, {
    projectId: project.id,
    title: "Gamma",
  });
  const delta = await newTask(workspace, bob.credentials, {
    projectId: project.id,
    title: "Delta",
  });
  const epsilon = await newTask(workspace, bob.credentials, {
    projectId: project.id,
    title: "Epsilon",
  });
  await commentOn(workspace, ada.credentials, gamma.id, "Noted");
  written(
    await patchTask(workspace, ada.credentials, delta.id, {
      statusId: project.statuses.done,
    }),
  );
  const db = database(workspace.pool);
  const by = await systemActor(db);
  await transactWithEvents(db, async () => ({
    result: undefined,
    events: [
      newEvent(
        "pull_request.updated",
        by,
        { type: "task", id: epsilon.id },
        {
          object: {
            url: "https://github.com/acme/web/pull/7",
            state: "merged",
            draft: false,
            review: "approved",
            checks: "passing",
          },
          previous: { state: "open" },
        },
        ProjectId.parse(project.id),
        epsilon.id,
      ),
    ],
  }));
}

export async function eventsOf(
  workspace: Workspace,
  taskId: string,
  as: Credentials = workspace.admin,
): Promise<Event[]> {
  const sent = await send(
    workspace.app,
    "GET",
    "/api/v1/events?types=task.*,comment.*&limit=500",
    { as },
  );
  expect(sent.status).toBe(200);
  return EventsPage.parse(sent.body).data.filter(
    (event) => event.taskId === taskId,
  );
}

export async function eventsAfter(
  workspace: Workspace,
  after: number,
  types: string,
  as: Credentials = workspace.admin,
): Promise<Event[]> {
  const events: Event[] = [];
  let cursor = after;
  for (;;) {
    const sent = await send(
      workspace.app,
      "GET",
      `/api/v1/events?after=${cursor}&types=${types}&limit=500`,
      { as },
    );
    expect(sent.status).toBe(200);
    const page = EventsPage.parse(sent.body);
    if (page.data.length === 0) return events;
    events.push(...page.data);
    cursor = page.lastSeq;
  }
}

export async function lastSeq(workspace: Workspace): Promise<number> {
  const { rows } = await workspace.pool.query<{ last: number }>(
    "SELECT coalesce(max(seq), 0)::integer AS last FROM event",
  );
  return rows[0]?.last ?? 0;
}

export function eventsOfType<Type extends Event["type"]>(
  events: readonly Event[],
  type: Type,
): Extract<Event, { type: Type }>[] {
  return events.filter(
    (event): event is Extract<Event, { type: Type }> => event.type === type,
  );
}

export function relayOf(results: readonly TaskWriteResult[]): TaskChange[] {
  return results.flatMap(({ change }) =>
    change?.change.relay ? [change.change] : [],
  );
}

export function relayFromEvents(events: readonly Event[]): TaskChange[] {
  const trail = new Map<string, TaskChange>();
  for (const event of events) {
    if (event.type === "task.assigned" || event.type === "task.delegated") {
      if (!trail.has(event.data.change.id)) {
        trail.set(event.data.change.id, event.data.change);
      }
    }
  }
  return [...trail.values()];
}

export function replayRelay(trail: readonly TaskChange[]): {
  assigneeId: string | null;
  delegateId: string | null;
} {
  let held: { assigneeId: string | null; delegateId: string | null } = {
    assigneeId: null,
    delegateId: null,
  };
  for (const { changes } of trail) {
    held = {
      assigneeId: changes.assigneeId ? changes.assigneeId.to : held.assigneeId,
      delegateId: changes.delegateId ? changes.delegateId.to : held.delegateId,
    };
  }
  return held;
}

export async function storedRows(
  workspace: Workspace,
  table: "task_change" | "comment",
  taskId: string,
): Promise<number> {
  const { rows } = await workspace.pool.query<{ count: number }>(
    `SELECT count(*)::integer AS count FROM ${table} WHERE task_id = $1`,
    [taskId],
  );
  return rows[0]?.count ?? 0;
}
