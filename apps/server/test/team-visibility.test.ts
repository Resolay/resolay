import {
  type ProblemSlug,
  problemStatus,
  type Scope,
  type TeamVisibility,
} from "@resolay/schema";
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { type Credentials, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgent,
  agentToken,
  changeVisibility,
  createProject,
  joinAsOwner,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  commentOn,
  lastSeq,
  link,
  newTask,
  patchTask,
  person,
  refused,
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

test("a create without a visibility makes a private team, and one that asks for a public team makes a public one, on both the project and the team routes", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  for (const [route, keys] of [
    [routes[0], ["ENG", "WEB"]],
    [routes[1], ["OPS", "HUB"]],
  ] as const) {
    for (const [key, visibility] of [
      [keys[0], undefined],
      [keys[1], "public"],
    ] as const) {
      const created = await send(app, "POST", route, {
        as: admin,
        body: { key, name: key, visibility },
      });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({
        key,
        visibility: visibility ?? "private",
      });
    }
  }
  const expected = [
    { key: "ACM", visibility: "private" },
    { key: "ENG", visibility: "private" },
    { key: "HUB", visibility: "public" },
    { key: "OPS", visibility: "private" },
    { key: "WEB", visibility: "public" },
  ];
  expect(await storedVisibility(workspace)).toEqual(expected);
  expect(await publicAtEachEvent(workspace, "project.created")).toEqual([
    false,
    false,
    true,
    false,
    true,
  ]);
  const refused = await send(app, "POST", routes[1], {
    as: admin,
    body: { key: "BAD", name: "Bad", visibility: "secret" },
  });
  expect(refused.status).toBe(400);
});

test("a visibility together with another field is refused on both routes and changes nothing, and alone it changes the team", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  await createProject(workspace, admin, "ENG");
  for (const route of routes) {
    const patch = (body: Record<string, unknown>) =>
      send(app, "PATCH", `${route}/ENG`, { as: admin, body });
    for (const others of [
      { name: "Renamed" },
      { key: "NEW" },
      { agentGuidance: null },
    ]) {
      for (const visibility of ["public", "private"]) {
        const refused = await patch({ ...others, visibility });
        expect(refused.status, JSON.stringify(others)).toBe(400);
      }
    }
    expect(await answered(workspace, admin, `${route}/ENG`)).toMatchObject({
      key: "ENG",
      name: "ENG project",
      visibility: "private",
    });
    for (const visibility of ["public", "private"]) {
      const changed = await patch({ visibility });
      expect([changed.status, changed.body]).toMatchObject([
        200,
        { name: "ENG project", visibility },
      ]);
    }
  }
});

async function visibilityEntries(workspace: Workspace) {
  const { data } = (await answered(
    workspace,
    workspace.admin,
    "/api/v1/audit-entries?type=teamVisibilityChange",
  )) as { data: { actor: { id: string }; metadata: object }[] };
  return data
    .toReversed()
    .map(({ actor, metadata }) => ({ by: actor.id, ...metadata }));
}

test("a change writes one public event and one audit entry in both directions, a repeated one writes nothing, and what happened while the team was private stays private", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const lead = await person(workspace, "lead");
  const noah = await person(workspace, "noah");
  const team = await createProject(workspace, lead.credentials, "ENG");
  await joinAsOwner(workspace, team.key);
  await newTask(workspace, lead.credentials, {
    projectId: team.id,
    title: "Written while private",
  });
  const before = await lastSeq(workspace);
  const change = async (visibility: TeamVisibility) => {
    const sent = await changeVisibility(
      workspace,
      lead.credentials,
      "ENG",
      visibility,
    );
    expect(sent.status, sent.text).toBe(200);
  };
  await change("private");
  expect(await lastSeq(workspace)).toBe(before);
  expect(await visibilityEntries(workspace)).toEqual([]);

  await change("public");
  await change("public");
  const { data: read } = (await answered(
    workspace,
    noah.credentials,
    "/api/v1/events",
  )) as { data: AnsweredEvent[] };
  expect(
    read.filter(({ teamId }) => teamId === team.id).map(({ type }) => type),
  ).toEqual(["project.updated"]);
  await change("private");
  await change("private");

  expect(await storedAfter(workspace, before)).toEqual([
    { type: "project.updated", team: "ENG", public: true },
    { type: "project.updated", team: "ENG", public: true },
  ]);
  const { myRole: _, pullRequestStatuses: ___, ...snapshot } = team;
  expect((await eventsOfTeam(workspace, team.id)).slice(1)).toStrictEqual([
    {
      type: "project.updated",
      object: { ...snapshot, visibility: "public" },
      previous: { visibility: "private" },
    },
    {
      type: "project.updated",
      object: { ...snapshot, visibility: "private" },
      previous: { visibility: "public" },
    },
  ]);
  const entry = { by: lead.id, outcome: "success", teamId: team.id };
  expect(await visibilityEntries(workspace)).toEqual([
    { ...entry, from: "private", to: "public" },
    { ...entry, from: "public", to: "private" },
  ]);
  const renamed = await send(workspace.app, "PATCH", "/api/v1/teams/ENG", {
    as: admin,
    body: { name: "Engineering" },
  });
  expect(renamed.status).toBe(200);
  expect((await storedAfter(workspace, before)).at(-1)).toEqual({
    type: "project.updated",
    team: "ENG",
    public: false,
  });
});

test("only a person who manages the team changes its visibility, and neither an agent nor an MCP client does", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const lead = await person(workspace, "lead");
  const mia = await person(workspace, "mia");
  const noah = await person(workspace, "noah");
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const joined = await adminWhoIsNotAnOwner(workspace, "joined");
  const bot = await addAgent(workspace, "bot");
  const team = await createProject(workspace, lead.credentials, "ENG");
  await setMember(workspace, "ENG", mia.id, "member", lead.credentials);
  await setMember(workspace, "ENG", joined.id, "member", lead.credentials);
  await setMember(workspace, "ENG", bot.id, "admin", lead.credentials);
  const token = (as: Credentials, ...scopes: Scope[]) =>
    personalToken(workspace, as, ["read", "tasks:write", ...scopes]);
  const mcp = { "Resolay-Client": "mcp" };
  const callers: [
    name: string,
    as: Credentials,
    problem: ProblemSlug | null,
    headers?: Record<string, string>,
  ][] = [
    ["team owner", lead.credentials, null],
    ["team owner's token", await token(lead.credentials), null],
    ["workspace owner", admin, "not-found"],
    [
      "workspace owner's token with admin",
      await token(admin, "admin"),
      "not-found",
    ],
    ["workspace owner's token", await token(admin), "not-found"],
    ["joined admin", joined.credentials, null],
    ["joined admin's token", await token(joined.credentials), "forbidden"],
    ["admin outside", ada.credentials, "not-found"],
    ["member", mia.credentials, "forbidden"],
    ["person outside", noah.credentials, "not-found"],
    ["token of a person outside", await token(noah.credentials), "not-found"],
    [
      "team owner's token without tasks:write",
      await personalToken(workspace, lead.credentials, ["read"]),
      "forbidden",
    ],
    [
      "agent that is a team owner",
      await agentToken(workspace, bot),
      "humans-only",
    ],
    [
      "team owner's MCP client",
      await token(lead.credentials),
      "forbidden",
      mcp,
    ],
    [
      "workspace owner's MCP client",
      await token(admin, "admin"),
      "forbidden",
      mcp,
    ],
  ];
  for (const from of ["private", "public"] as const) {
    for (const [name, as, problem, headers] of callers) {
      await workspace.pool.query(
        "UPDATE project SET visibility = $1 WHERE id = $2",
        [from, team.id],
      );
      const to = from === "private" ? "public" : "private";
      const sent = await send(app, "PATCH", "/api/v1/teams/ENG", {
        as,
        body: { visibility: to },
        ...(headers && { headers }),
      });
      const label = `${name} from ${from}: ${sent.text}`;
      expect(sent.status, label).toBe(problem ? problemStatus(problem) : 200);
      if (problem) refused(sent, problem);
      expect(await storedVisibility(workspace), label).toContainEqual({
        key: "ENG",
        visibility: problem ? from : to,
      });
    }
  }
}, 60_000);

test("a team owner who becomes a member while the change waits for the team gets 403, and the team stays private", async () => {
  const workspace = await setUpWorkspace();
  const lead = await person(workspace, "lead");
  const team = await createProject(workspace, lead.credentials, "ENG");
  const sent = await requestDuringChange(workspace, {
    lock: (tx) =>
      tx.execute(sql`SELECT FROM project WHERE id = ${team.id} FOR UPDATE`),
    request: () =>
      changeVisibility(workspace, lead.credentials, "ENG", "public"),
    beforeCommit: (tx) =>
      tx.execute(
        sql`UPDATE project_member SET role = 'member' WHERE project_id = ${team.id} AND actor_id = ${lead.id}`,
      ),
  });
  refused(sent, "forbidden");
  expect(await storedVisibility(workspace)).toContainEqual({
    key: "ENG",
    visibility: "private",
  });
  expect(await visibilityEntries(workspace)).toEqual([]);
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
