import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { TaskDetail, type TaskId } from "@resolay/schema";
import { expect, test } from "vitest";
import { database } from "../src/db/client.ts";
import { contextBundle } from "../src/db/context.ts";
import { tasksNamed } from "../src/db/tasks.ts";
import { fanOut } from "../src/events/dispatcher.ts";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { appFor, type Credentials, send } from "./client.ts";
import {
  addAgent,
  addUser,
  agentToken,
  changeVisibility,
  createProject,
  joinAsOwner,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { postMcp, toolCall } from "./mcp-client.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import {
  act,
  commentOn,
  link,
  listTasks,
  newTask,
  patchTask,
  postTask,
  refused,
  written,
} from "./task-fixtures.ts";

const decisions = {
  previewWorkspaceView: "list",
  listTasks: "list",
  listAgentTasks: "list",
  listTaskSpans: "list",
  listActivity: "list",
  listActivityTasks: "list",
  listNotifications: "personal",
  listFavorites: "personal",
  getAgentTaskCounts: "counts",
  listOutcomes: "list",
  getOutcome: "project",
  listInitiativeTasks: "project",
  getInitiativeTask: "project",
  saveInitiativeTask: "write",
  listMilestoneTasks: "project",
  getMilestoneTask: "project",
  saveMilestoneTask: "write",
  getTask: "task",
  getTaskGraph: "task",
  getTaskTimeline: "task",
  getTeamDeletionPreview: "team",
  listComments: "task",
  listTaskSubscribers: "task",
  createOutcome: "write",
  updateOutcome: "write",
  archiveOutcome: "write",
  restoreOutcome: "write",
  updateComment: "write",
  updateNotification: "write",
  createFavorite: "write",
  moveFavorite: "write",
  createTask: "write",
  updateTask: "write",
  reorderTask: "write",
  archiveTask: "write",
  restoreTask: "write",
  setTaskArchiveState: "write",
  createDependency: "write",
  deleteDependency: "write",
  createComment: "write",
  setCommentReaction: "write",
  subscribeToTask: "write",
  unsubscribeFromTask: "write",
  readTaskNotifications: "write",
  listEvents: "events",
  listConnectionEvents: "events",
} as const;

type Operation = keyof typeof decisions;

function taskRoutes() {
  const { paths, components } = JSON.parse(
    readFileSync(
      new URL("../../../packages/schema/openapi.json", import.meta.url),
      "utf8",
    ),
  ) as {
    paths: Record<
      string,
      Record<
        string,
        { operationId: Operation; responses: Record<string, unknown> }
      >
    >;
    components: { schemas: Record<string, unknown> };
  };
  function containsTask(value: unknown, seen = new Set<string>()): boolean {
    if (!value || typeof value !== "object") return false;
    if ("$ref" in value && typeof value.$ref === "string") {
      const name = value.$ref.replace("#/components/schemas/", "");
      if (seen.has(name)) return false;
      seen.add(name);
      return (
        ["Task", "TaskId", "TaskIdentifier", "TaskCounts", "Favorite"].includes(
          name,
        ) || containsTask(components.schemas[name], seen)
      );
    }
    return Object.entries(value).some(
      ([key, part]) => key === "taskId" || containsTask(part, seen),
    );
  }
  const routes = Object.entries(paths).flatMap(([path, methods]) =>
    Object.values(methods).flatMap(({ operationId, responses }) =>
      /task|\{ref\}/i.test(path) ||
      Object.entries(responses).some(
        ([status, answer]) => status.startsWith("2") && containsTask(answer),
      )
        ? [{ operationId, path }]
        : [],
    ),
  );
  expect(
    routes.map(({ operationId }) => operationId).sort(),
    "Decide how each new task route handles a deleted team, or mark it as a team read, a write, or an event read.",
  ).toEqual(Object.keys(decisions).sort());
  return routes;
}

function deleted(w: Workspace, id: string, hide: boolean) {
  return w.pool.query(
    `UPDATE project SET deleted_at = CASE WHEN $2 THEN now() END,
      deletion_deadline = CASE WHEN $2 THEN now() + interval '720 hours' END WHERE id = $1`,
    [id, hide],
  );
}

test("task reads match missing tasks during deletion and return the original bytes after restore", async () => {
  const routes = taskRoutes();
  const w = await setUpWorkspace();
  const lead = await addUser(w, "lead");
  const member = await addUser(w, "member");
  const joined = await adminWhoIsNotAnOwner(w, "joined");
  const outside = await adminWhoIsNotAnOwner(w, "outside");
  const visitor = await addUser(w, "visitor");
  const bot = await addAgent(w, "helper");
  const agent = await agentToken(w, bot, ["read"]);
  const team = await createProject(w, lead.credentials, "WORK");
  await joinAsOwner(w, team.key);
  for (const actor of [member, joined, bot])
    await setMember(w, team.key, actor.id);
  expect((await changeVisibility(w, w.admin, team.key, "public")).status).toBe(
    200,
  );
  const project = result(
    await outcomes(w, w.admin).create({
      name: "Delivery",
      leadTeamId: team.id,
    }),
    201,
  );
  const task = await newTask(w, lead.credentials, {
    projectId: team.id,
    title: "Draft",
    assigneeId: member.id,
    outcomeId: project.id,
    pullRequests: [{ url: "https://github.com/example/repo/pull/1" }],
  });
  const held = await newTask(w, w.admin, {
    projectId: team.id,
    title: "Review",
    assigneeId: bot.id,
  });
  const initiativeId = randomUUID();
  await w.pool.query(
    `with plan as (
       insert into initiative(id, home_outcome_id, name, goal, owner_id, owner_kind, target_on)
       values ($1, $2, 'Pilot', 'Open', $3, 'human', current_date) returning id
     ), home as (
       insert into initiative_outcome(initiative_id, outcome_id) select id, $2 from plan
     ) insert into required_task(initiative_id, task_id, origin) select id, $4, 'initial' from plan`,
    [initiativeId, project.id, member.id, task.id],
  );
  const milestoneId = randomUUID();
  await w.pool.query(
    `with plan as (
       insert into milestone(id, outcome_id, name, target_on)
       values ($1, $2, 'Beta', current_date) returning id
     ) insert into required_task(milestone_id, outcome_id, task_id, origin)
       select id, $2, $3, 'initial' from plan`,
    [milestoneId, project.id, task.id],
  );
  await commentOn(w, lead.credentials, task.id, "Ready");
  await act(w, member.credentials, "POST", "/api/v1/favorites", {
    type: "task",
    id: task.id,
  });
  await fanOut(database(w.pool));
  const now = new Date(Date.now() + 1000);
  const app = appFor(w, { now: () => now });
  const since = new Date(now.getTime() - 86400000).toISOString();
  const readers = [
    ["workspace owner", w.admin],
    ["team owner", lead.credentials],
    ["member", member.credentials],
    ["joined admin", joined.credentials],
    ["outside admin", outside.credentials],
    ["visitor", visitor.credentials],
    ["agent", agent],
  ] as const;
  const queries: Partial<Record<Operation, string[]>> = {
    getTask: ["?include=relay,graph,comments,pullRequests"],
    listTasks: [
      "",
      "?q=Draft",
      "?assignee=me",
      "?activity=me&sort=-myActivityAt",
      "?pullRequest=https://github.com/example/repo/pull/1",
    ],
    listTaskSpans: [`?since=${since}`, `?since=${since}&ids=${task.id}`],
    listActivityTasks: ["report", "changes"].map(
      (mode) => `?since=${since}&mode=${mode}&joined=false`,
    ),
  };
  const missing = randomUUID();
  const read = async (as: Credentials, path: string) => {
    const { status, text } =
      path === "/api/v1/workspace-views/preview"
        ? await send(app, "POST", path, {
            as,
            body: { filter: [], timeZone: "UTC" },
          })
        : await send(app, "GET", path, { as });
    return { status, text };
  };
  const checks = [];
  for (const [role, as] of readers) {
    for (const { operationId, path: template } of routes) {
      const path = template.replace("{taskId}", task.id);
      const kind = decisions[operationId];
      if (kind === "team" || kind === "write" || kind === "events") continue;
      for (const query of queries[operationId] ?? [""]) {
        const url =
          path
            .replace("{ref}", task.identifier)
            .replace(
              "{id}",
              path.startsWith("/api/v1/initiatives/")
                ? initiativeId
                : path.startsWith("/api/v1/milestones/")
                  ? milestoneId
                  : project.id,
            ) + query;
        const label = `${role} ${url}`;
        const before = await read(as, url);
        const denied = role === "agent" && kind === "personal";
        expect(before.status, label).toBe(denied ? 403 : 200);
        const unknown =
          kind === "task" || kind === "project"
            ? await read(as, path.replace(/\{(ref|id)\}/, missing) + query)
            : null;
        if (unknown) expect(unknown.status, label).toBe(404);
        if (kind === "counts")
          expect(JSON.parse(before.text), label).toEqual({
            open: 1,
            blocked: 0,
          });
        if (kind === "personal" && role === "member")
          expect(before.text, label).toContain(task.id);
        if (kind === "list") {
          const mine = query.includes("assignee=me")
            ? role === "member"
            : query.includes("activity=me")
              ? role === "team owner"
              : true;
          if (mine)
            expect(before.text, label).toContain(
              operationId === "listOutcomes"
                ? project.id
                : operationId === "listAgentTasks"
                  ? held.id
                  : task.id,
            );
        }
        checks.push({ as, url, label, before, unknown, kind, denied });
      }
    }
  }
  await deleted(w, team.id, true);
  for (const { as, url, label, before, unknown, kind, denied } of checks) {
    const answer = await read(as, url);
    if (unknown || denied) expect(answer, label).toEqual(unknown ?? before);
    else {
      expect(answer.status, label).toBe(200);
      const body = JSON.parse(answer.text);
      if (kind === "counts")
        expect(body, label).toEqual({ open: 0, blocked: 0 });
      else expect(body.data ?? body.rows, label).toEqual([]);
      if ("quietOpen" in body) expect(body.quietOpen, label).toBe(0);
      expect(body.nextCursor ?? body.nextAgent ?? null, label).toBeNull();
    }
  }
  for (const name of ["team", "project"]) {
    for (const [, as] of readers)
      expect(await read(as, `/api/v1/tasks?${name}=${team.key}`)).toEqual(
        await read(as, `/api/v1/tasks?${name}=UNKNOWN`),
      );
  }
  await deleted(w, team.id, false);
  for (const { as, url, label, before } of checks)
    expect(await read(as, url), label).toEqual(before);
}, 60000);

test("every alias follows the current team when tasks cross in both directions", async () => {
  const w = await setUpWorkspace();
  const bot = await addAgent(w, "helper");
  const agent = await agentToken(w, bot, ["read"]);
  const source = await createProject(w, w.admin, "SOURCE");
  const target = await createProject(w, w.admin, "TARGET");
  for (const team of [source, target]) await setMember(w, team.key, bot.id);
  const former = result(
    await outcomes(w, w.admin).create({
      name: "Source work",
      leadTeamId: source.id,
    }),
    201,
  );
  const move = async (from: string, to: string) => {
    const first = await newTask(w, w.admin, {
      projectId: from,
      title: "Move",
      outcomeId: from === source.id ? former.id : undefined,
    });
    const moved = written(
      await patchTask(w, w.admin, first.id, { teamId: to }),
    ).task;
    const refs: string[] = [first.id, first.identifier, moved.identifier];
    for (const ref of [first.identifier, moved.identifier]) {
      if (ref.startsWith("SOURCE-"))
        refs.push(ref.replace("SOURCE", "RENAMED"));
    }
    return { moved, refs };
  };
  const out = await move(source.id, target.id);
  const into = await move(target.id, source.id);
  await act(w, w.admin, "PATCH", "/api/v1/teams/SOURCE", { key: "RENAMED" });
  const tool = async (id: string) => {
    const response = await postMcp(
      w.app,
      "/mcp/readonly",
      agent,
      toolCall("get_task", { id }),
    );
    expect(response.status).toBe(200);
    return response.json();
  };
  const unknown = await tool(randomUUID());
  expect(unknown).toMatchObject({ result: { isError: true } });
  for (const [sourceGone, targetGone] of [
    [false, false],
    [true, false],
    [false, true],
    [true, true],
    [false, false],
  ] as const) {
    await deleted(w, source.id, sourceGone);
    await deleted(w, target.id, targetGone);
    if (!targetGone) {
      const timeline = await send(
        w.app,
        "GET",
        `/api/v1/tasks/${out.moved.id}/timeline`,
        { as: w.admin },
      );
      expect(timeline.status).toBe(200);
      expect(timeline.text.includes(former.id)).toBe(!sourceGone);
    }
    for (const [{ refs, moved }, gone] of [
      [out, targetGone],
      [into, sourceGone],
    ] as const) {
      for (const ref of refs) {
        const read = await send(w.app, "GET", `/api/v1/tasks/${ref}`, {
          as: w.admin,
        });
        const answer = await tool(ref);
        if (gone) {
          refused(read, "not-found");
          expect(answer, ref).toEqual(unknown);
        } else {
          expect(read.body, ref).toMatchObject({ id: moved.id });
          expect(answer, ref).toMatchObject({
            result: { structuredContent: { id: moved.id } },
          });
        }
        if (ref === moved.id) continue;
        const linked = await tasksNamed(
          database(w.pool),
          { repositoryId: 1, number: 1 },
          new Map([[ref, "relates"]]),
        );
        expect(linked, ref).toEqual(gone ? [] : [[moved.id, "relates"]]);
        const search = await listTasks(w, w.admin, `q=${ref}`);
        expect(
          search.data.map((t) => t.id),
          ref,
        ).toEqual(gone ? [] : [moved.id]);
      }
    }
  }
}, 30000);

test("deleted neighbors look like private neighbors in details, ordering, counts, graphs and context", async () => {
  const w = await setUpWorkspace();
  const reader = await addUser(w, "reader");
  const shown = await createProject(w, w.admin, "OPEN");
  const hidden = await createProject(w, w.admin, "PRIVATE");
  await setMember(w, shown.key, reader.id);
  const create = (title: string, parentId?: string) =>
    newTask(w, w.admin, { projectId: hidden.id, title, parentId });
  const parent = await create("Parent");
  const root = await newTask(w, w.admin, {
    projectId: shown.id,
    title: "Center",
    parentId: parent.id,
  });
  const child = await create("Child", root.id);
  const blocker = await create("Blocker");
  const blocked = await create("Blocked");
  const beyond = await newTask(w, w.admin, {
    projectId: shown.id,
    title: "Beyond",
  });
  for (const [to, from] of [
    [root, blocker],
    [blocked, root],
    [blocker, beyond],
  ] as const)
    expect((await link(w, w.admin, to.id, from.id)).status).toBe(201);
  const read = async (as: Credentials) => {
    const responses = [];
    for (const suffix of [
      `/${root.id}?include=graph`,
      `/${root.id}/graph?order=topological`,
      "?rowContext=true&sort=statusSince",
      "?blocked=true",
      "?waiting=true",
    ]) {
      const answer = await send(w.app, "GET", `/api/v1/tasks${suffix}`, { as });
      expect(answer.status, answer.text).toBe(200);
      responses.push(answer.text);
    }
    return responses;
  };
  const context = (id: TaskId) =>
    database(w.pool).transaction((tx) => contextBundle(tx, id));
  const before = await read(w.admin);
  const bundle = await context(root.id);
  const privateRead = await read(reader.credentials);
  const detail = TaskDetail.parse(JSON.parse(privateRead[0] ?? ""));
  const placeholder = ({ id }: { id: string }) => ({ id, hidden: true });
  expect(detail.graph?.nodes).toEqual(
    expect.arrayContaining([parent, child, blocker, blocked].map(placeholder)),
  );
  expect(privateRead[1]).not.toContain(beyond.id);
  expect(privateRead).not.toEqual(before);
  await deleted(w, hidden.id, true);
  expect(await read(w.admin)).toEqual(privateRead);
  expect(await context(root.id)).toMatchObject({
    graph: {
      parent: placeholder(parent),
      children: [placeholder(child)],
      blockers: [placeholder(blocker)],
      blocking: [placeholder(blocked)],
    },
  });
  expect(await context(parent.id)).toBeUndefined();
  await deleted(w, hidden.id, false);
  expect(await read(w.admin)).toEqual(before);
  expect(await context(root.id)).toEqual(bundle);
});

test("task pages skip deleted teams before the limit and continue across a gap", async () => {
  const w = await setUpWorkspace();
  const first = await createProject(w, w.admin, "FIRST");
  const middle = await createProject(w, w.admin, "MIDDLE");
  const last = await createProject(w, w.admin, "LAST");
  const tasks = [];
  for (const team of [first, middle, middle, middle, last, first, last]) {
    tasks.push(
      await newTask(w, w.admin, { projectId: team.id, title: "Work" }),
    );
  }
  const expected = tasks
    .filter((t) => t.projectId !== middle.id)
    .map((t) => t.id);
  await deleted(w, middle.id, true);
  const query = "sort=createdAt&limit=2&q=Work";
  const start = await listTasks(w, w.admin, query);
  expect(start.data.map((t) => t.id)).toEqual(expected.slice(0, 2));
  expect(start.nextCursor).toBeTruthy();
  const end = await listTasks(
    w,
    w.admin,
    `${query}&cursor=${start.nextCursor}`,
  );
  expect(end.data.map((t) => t.id)).toEqual(expected.slice(2));
  expect(end.nextCursor).toBeNull();
});

test("replays require the current task and the teams in the saved answer without repeating writes", async () => {
  const w = await setUpWorkspace();
  const source = await createProject(w, w.admin, "SOURCE");
  const other = await createProject(w, w.admin, "OTHER");
  const as = w.admin;
  const create = () =>
    postTask(
      w,
      as,
      { teamId: source.id, title: "Draft" },
      { "Idempotency-Key": "create" },
    );
  const created = await create();
  const { task } = written(created, 201);
  const update = () =>
    patchTask(
      w,
      as,
      task.identifier,
      { title: "Ready" },
      { "Idempotency-Key": "update" },
    );
  const comment = () =>
    send(w.app, "POST", `/api/v1/tasks/${task.id}/comments`, {
      as,
      body: { body: "Discuss" },
      headers: { "Idempotency-Key": "comment" },
    });
  const project = () =>
    outcomes(w, as).create(
      { name: "Delivery", leadTeamId: other.id, teamIds: [source.id] },
      "project",
    );
  const saved = [
    [create, created],
    [update, await update()],
    [comment, await comment()],
    [project, await project()],
  ] as const;
  expect(saved.map(([, answer]) => answer.status)).toEqual([
    201, 200, 201, 201,
  ]);
  const counts = async () =>
    (
      await w.pool.query(`SELECT (SELECT count(*) FROM task) AS tasks,
    (SELECT count(*) FROM task_change) AS changes, (SELECT count(*) FROM comment) AS comments,
    (SELECT count(*) FROM outcome) AS projects, (SELECT count(*) FROM event) AS events`)
    ).rows;
  const before = await counts();
  const originalBytes = await Promise.all(
    saved.map(async ([request]) => (await request()).text),
  );
  await deleted(w, source.id, true);
  for (const [request] of saved) refused(await request(), "not-found");
  await deleted(w, source.id, false);
  for (const [i, [request, original]] of saved.entries()) {
    const replay = await request();
    expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
    expect(replay.status).toBe(original.status);
    expect(replay.body).toEqual(original.body);
    expect(replay.text).toBe(originalBytes[i]);
  }
  expect(await counts()).toEqual(before);
  written(await patchTask(w, as, task.id, { projectId: other.id }));
  await deleted(w, source.id, true);
  refused(await create(), "not-found");
  refused(await update(), "not-found");
  await deleted(w, source.id, false);
  expect((await create()).body).toEqual(created.body);
  await deleted(w, other.id, true);
  for (const request of [create, update, comment])
    refused(await request(), "not-found");
});
