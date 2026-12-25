import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import { createProject, setUpWorkspace, type Workspace } from "./fixtures.ts";
import {
  commentOn,
  lastSeq,
  link,
  newTask,
  patchTask,
  statusIdOf,
  written,
} from "./task-fixtures.ts";

const routes = ["/api/v1/projects", "/api/v1/teams"] as const;

async function answered(
  { app }: Workspace,
  as: Credentials,
  path: string,
): Promise<unknown> {
  const sent = await send(app, "GET", path, { as });
  expect(sent.status, path).toBe(200);
  return sent.body;
}

async function storedVisibility({ pool }: Workspace) {
  const { rows } = await pool.query(
    "SELECT key, visibility FROM project ORDER BY key",
  );
  return rows;
}

type AnsweredEvent = {
  type: string;
  teamId: string;
  data: Record<string, unknown>;
};

async function eventsOfTeam(workspace: Workspace, teamId: string) {
  const { data } = (await answered(
    workspace,
    workspace.admin,
    "/api/v1/events?types=project.created,project.updated&limit=500",
  )) as { data: AnsweredEvent[] };
  return data
    .filter((event) => event.teamId === teamId)
    .map((event) => ({ type: event.type, ...event.data }));
}

async function publicAtEachEvent({ pool }: Workspace, type: string) {
  const { rows } = await pool.query<{ team_public: boolean }>(
    "SELECT team_public FROM event WHERE type = $1 ORDER BY seq",
    [type],
  );
  return rows.map((row) => row.team_public);
}

test("a new team is private on both the project and the team routes, also when the create asks for a public one", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  for (const [route, key] of [
    [routes[0], "ENG"],
    [routes[1], "OPS"],
  ] as const) {
    const created = await send(app, "POST", route, {
      as: admin,
      body: { key, name: key, visibility: "public" },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ key, visibility: "private" });
  }
  for (const route of routes) {
    expect(await answered(workspace, admin, route)).toMatchObject({
      data: [
        { key: "ACM", visibility: "private" },
        { key: "ENG", visibility: "private" },
        { key: "OPS", visibility: "private" },
      ],
    });
    expect(await answered(workspace, admin, `${route}/ENG`)).toMatchObject({
      key: "ENG",
      visibility: "private",
    });
  }
  expect(await storedVisibility(workspace)).toEqual([
    { key: "ACM", visibility: "private" },
    { key: "ENG", visibility: "private" },
    { key: "OPS", visibility: "private" },
  ]);
});

test("an update that sends a visibility is refused on both routes and changes nothing, and an update without one answers the visibility", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  await createProject(workspace, admin, "ENG");
  for (const route of routes) {
    for (const body of [
      { visibility: "public" },
      { visibility: "private" },
      { name: "Renamed", visibility: "public" },
    ]) {
      const refused = await send(app, "PATCH", `${route}/ENG`, {
        as: admin,
        body,
      });
      expect(refused.status, JSON.stringify(body)).toBe(400);
    }
    expect(await answered(workspace, admin, `${route}/ENG`)).toMatchObject({
      name: "ENG project",
      visibility: "private",
    });
    const renamed = await send(app, "PATCH", `${route}/ENG`, {
      as: admin,
      body: { name: "ENG project" },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ visibility: "private" });
  }
});

test("the events of a new and of a renamed team carry its visibility, and an event stored without one is answered without it", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const team = await createProject(workspace, admin, "ENG");
  const renamed = await send(app, "PATCH", "/api/v1/teams/ENG", {
    as: admin,
    body: { name: "Engineering" },
  });
  expect(renamed.status).toBe(200);
  const { myRole: _, pullRequestStatuses: ___, ...snapshot } = team;
  const current = [
    { type: "project.created", object: snapshot },
    {
      type: "project.updated",
      object: { ...snapshot, name: "Engineering" },
      previous: { name: "ENG project" },
    },
  ];
  expect(snapshot.visibility).toBe("private");
  expect(await eventsOfTeam(workspace, team.id)).toStrictEqual(current);

  await pool.query(
    "UPDATE event SET data = data #- '{object,visibility}' WHERE type LIKE 'project.%'",
  );

  const { visibility: __, ...earlier } = snapshot;
  expect(await eventsOfTeam(workspace, team.id)).toStrictEqual([
    { type: "project.created", object: earlier },
    { ...current[1], object: { ...earlier, name: "Engineering" } },
  ]);
});

async function storedAfter({ pool }: Workspace, seq: number) {
  const { rows } = await pool.query(
    "SELECT e.type, p.key AS team, e.team_public AS public FROM event e LEFT JOIN project p ON p.id = e.project_id WHERE e.seq > $1 ORDER BY e.seq",
    [seq],
  );
  return rows;
}

test("one write with events of a public and of a private team stores for each event the flag of its own team, and a move stores the flag of the team the task moves to", async () => {
  const workspace = await setUpWorkspace();
  const { admin, pool } = workspace;
  const eng = await createProject(workspace, admin, "ENG");
  const ops = await createProject(workspace, admin, "OPS");
  await pool.query(
    "UPDATE project SET visibility = 'public' WHERE key = 'ENG'",
  );
  const blocker = await newTask(workspace, admin, {
    projectId: eng.id,
    title: "Blocks a task of the private team",
  });
  const waiting = await newTask(workspace, admin, {
    projectId: ops.id,
    title: "Waits for a task of the public team",
  });
  expect((await link(workspace, admin, waiting.id, blocker.id)).status).toBe(
    201,
  );

  const beforeCompletion = await lastSeq(workspace);
  written(
    await patchTask(workspace, admin, blocker.id, {
      statusId: await statusIdOf(workspace, "ENG", "completed"),
    }),
  );
  expect(await storedAfter(workspace, beforeCompletion)).toEqual([
    { type: "task.updated", team: "ENG", public: true },
    { type: "task.unblocked", team: "OPS", public: false },
  ]);

  const beforeMoves = await lastSeq(workspace);
  written(await patchTask(workspace, admin, blocker.id, { projectId: ops.id }));
  written(await patchTask(workspace, admin, waiting.id, { projectId: eng.id }));
  expect(await storedAfter(workspace, beforeMoves)).toEqual([
    { type: "task.updated", team: "OPS", public: false },
    { type: "task.updated", team: "ENG", public: true },
  ]);
});

test("each event stores whether its team was public when it was appended, and the team routes answer the stored visibility", async () => {
  const workspace = await setUpWorkspace();
  const { admin, pool } = workspace;
  const team = await createProject(workspace, admin, "ENG");
  await createProject(workspace, admin, "OPS");
  const task = await newTask(workspace, admin, {
    projectId: team.id,
    title: "Written while private",
  });
  await pool.query(
    "UPDATE project SET visibility = 'public' WHERE key = 'ENG'",
  );
  await commentOn(workspace, admin, task.id, "Written while public");
  await newTask(workspace, admin, {
    projectId: team.id,
    title: "Written while public",
  });

  expect(await publicAtEachEvent(workspace, "task.created")).toEqual([
    false,
    true,
  ]);
  expect(await publicAtEachEvent(workspace, "comment.created")).toEqual([true]);
  expect(await publicAtEachEvent(workspace, "project.created")).toEqual([
    false,
    false,
    false,
  ]);
  expect(await publicAtEachEvent(workspace, "actor.created")).toEqual([false]);
  for (const route of routes) {
    expect(await answered(workspace, admin, route)).toMatchObject({
      data: [
        { key: "ACM", visibility: "private" },
        { key: "ENG", visibility: "public" },
        { key: "OPS", visibility: "private" },
      ],
    });
    expect(await answered(workspace, admin, `${route}/ENG`)).toMatchObject({
      visibility: "public",
    });
  }
});

test("an event that waits for the head of the log while its team becomes public is stored as public", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const team = await createProject(workspace, admin, "ENG");
  const task = await newTask(workspace, admin, {
    projectId: team.id,
    title: "Commented during the change",
  });

  await requestDuringChange(workspace, {
    lock: (tx) => tx.execute(sql`SELECT FROM event_log_head FOR UPDATE`),
    request: () => commentOn(workspace, admin, task.id, "After the change"),
    beforeCommit: (tx) =>
      tx.execute(
        sql`UPDATE project SET visibility = 'public' WHERE id = ${team.id}`,
      ),
  });

  expect(await publicAtEachEvent(workspace, "task.created")).toEqual([false]);
  expect(await publicAtEachEvent(workspace, "comment.created")).toEqual([true]);
});
