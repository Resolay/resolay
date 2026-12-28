import {
  ActorId,
  ChatTarget,
  type Project,
  type ProjectId,
  type Task,
  TeamDeletionPreview,
} from "@resolay/schema";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import { matchesTeamDeletionPreview } from "../src/db/team-deletion.ts";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { type Credentials, type Sent, secretKey, send } from "./client.ts";
import {
  addAgent,
  addUser,
  adminId,
  agentToken,
  changeVisibility,
  createProject,
  oauthToken,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { holdQuery, settledBeforeTeardown } from "./held-locks.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import {
  act,
  commentOn,
  link,
  newTask,
  person,
  refused,
  statusIdOf,
  taskAction,
} from "./task-fixtures.ts";

function preview({ app }: Workspace, key: string, as?: Credentials) {
  return send(app, "GET", `/api/v1/teams/${key}/deletion-preview`, {
    ...(as && { as }),
  });
}

function answered(sent: Sent) {
  expect(sent.status, sent.text).toBe(200);
  expect(sent.headers.get("cache-control")).toBe("no-store");
  return TeamDeletionPreview.parse(sent.body);
}

async function setup() {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const ownerId = ActorId.parse(await adminId(workspace));
  const team = await createProject(workspace, admin, "ENG");
  const other = await createProject(workspace, admin, "OPS");
  const addTask = (project: Project, title: string, fields = {}) =>
    newTask(workspace, admin, { projectId: project.id, title, ...fields });
  return { workspace, admin, ownerId, team, other, addTask };
}

test("team management for private and public teams requires a browser session", async () => {
  const { workspace, admin, team, other } = await setup();
  expect(
    (await changeVisibility(workspace, admin, other.key, "public")).status,
  ).toBe(200);
  const teamOwner = await person(workspace, "team-owner");
  const joinedAdmin = await adminWhoIsNotAnOwner(workspace, "joined-admin");
  const outsideAdmin = await adminWhoIsNotAnOwner(workspace, "outside-admin");
  const member = await person(workspace, "joined-member");
  const outsider = await person(workspace, "outside-member");
  const workspaceOwner = await addUser(workspace, "workspace-owner", "admin");
  const agent = await addAgent(workspace, "team-agent");
  const robot = await agentToken(workspace, agent);
  for (const { key } of [team, other]) {
    await setMember(workspace, key, teamOwner.id, "admin");
    await setMember(workspace, key, joinedAdmin.id);
    await setMember(workspace, key, member.id);
    await setMember(workspace, key, agent.id, "admin");
  }
  const rows = [
    [workspaceOwner, 200, 200],
    [teamOwner, 200, 200],
    [joinedAdmin, 200, 200],
    [outsideAdmin, 404, 403],
    [member, 403, 403],
    [outsider, 404, 403],
  ] as const;
  for (const [{ credentials, id }, privateStatus, publicStatus] of rows) {
    const token = await personalToken(workspace, credentials, ["read"]);
    const app = await oauthToken(workspace, id);
    for (const [key, status] of [
      [team.key, privateStatus],
      [other.key, publicStatus],
    ] as const) {
      expect(
        (await preview(workspace, key, credentials)).status,
        `session ${id} ${key}`,
      ).toBe(status);
      for (const as of [token, robot, app])
        refused(await preview(workspace, key, as), "session-required");
    }
  }
  const hidden = await preview(workspace, team.key, outsider.credentials);
  const absent = await preview(workspace, "NONE", outsider.credentials);
  expect([hidden.status, hidden.text]).toEqual([absent.status, absent.text]);
  refused(await preview(workspace, team.key), "unauthenticated");
  refused(
    await send(
      workspace.app,
      "GET",
      `/api/v1/teams/${team.key}/deletion-preview`,
      {
        as: admin,
        headers: { "Resolay-Client": "mcp" },
      },
    ),
    "session-required",
  );
});

test("counts team records and makes a product-wide statement about personal views and favorites", async () => {
  const { workspace, admin, ownerId, team, other, addTask } = await setup();
  const { pool } = workspace;
  const open = await addTask(team, "Open task");
  const done = await statusIdOf(workspace, team.key, "completed");
  const canceled = await statusIdOf(workspace, team.key, "canceled");
  await addTask(team, "Completed task", { statusId: done });
  await addTask(team, "Canceled task", { statusId: canceled });
  const archived = await addTask(team, "Archived task", { statusId: done });
  expect(
    (await taskAction(workspace, admin, archived.id, "archive")).status,
  ).toBe(200);
  await addTask(other, "Outside");
  const root = await commentOn(workspace, admin, open.id, "Thread");
  await pool.query(
    `insert into comment (task_id, author_id, author_kind, type, body, parent_id, deleted_at)
     values ($1, $2, 'human', 'comment', 'Reply', $3, null),
       ($1, $2, 'human', 'comment', 'Deleted reply', $3, now())`,
    [open.id, ownerId, root.id],
  );
  await commentOn(workspace, admin, archived.id, "Archived comment");
  const projectApi = outcomes(workspace, admin);
  const single = result(
    await projectApi.create({ name: "Solo work", leadTeamId: team.id }),
    201,
  );
  const led = result(
    await projectApi.create({
      name: "Shared work",
      leadTeamId: team.id,
      teamIds: [other.id],
    }),
    201,
  );
  result(await projectApi.archive(led.id));
  result(
    await projectApi.create({
      name: "Outside lead",
      leadTeamId: other.id,
      teamIds: [team.id],
    }),
    201,
  );
  const agent = await addAgent(workspace, "team-agent");
  await setMember(workspace, team.key, agent.id);
  await pool.query(
    `insert into webhook_subscription
       (owner_id, owner_kind, url, event_filter, resource, team_id, signing_secret, fanout_seq)
     values ($1, 'human', 'https://example.test', '{}', 'team', $2, ''::bytea, 0),
       ($1, 'human', 'https://example.test', '{}', 'workspace', null, ''::bytea, 0)`,
    [ownerId, team.id],
  );
  await pool.query(
    `insert into chat_integration (target, url, url_hint, project_id, created_by_id, fanout_seq)
     values ($1, ''::bytea, 'https://example.test', $2, $3, 0)`,
    [ChatTarget.options[0], team.id, ownerId],
  );
  await act(workspace, admin, "POST", "/api/v1/templates", {
    teamId: team.id,
    name: "Template",
  });
  await pool.query(
    `with linked as (insert into pull_request (owner, name, number) values ('org', 'repo', 1) returning id)
     insert into task_pull_request (task_id, pull_request_id, created_by, created_at)
     select $1, id, $2, now() from linked`,
    [open.id, ownerId],
  );
  await pool.query(
    `insert into saved_view (project_id, owner_id, name, shared, view_type, filter, display, time_zone, updated_by)
     values ($1, $2, 'Shared view', true, 'allTasks', '[]', '{}', 'UTC', $2)`,
    [team.id, ownerId],
  );
  const before = answered(await preview(workspace, team.key, admin));
  expect(before.counts).toEqual({
    openTasks: 1,
    closedTasks: 2,
    archivedTasks: 1,
    comments: 3,
    ledProjects: 2,
    sharedProjects: 1,
    people: 1,
    agents: 1,
    webhooks: 1,
    channels: 1,
    sharedViews: 1,
    templates: 1,
    pullRequestLinks: 1,
  });
  expect(before.blockers.ledProjects).toEqual(
    expect.arrayContaining([
      { id: single.id, name: single.name, archived: false },
      { id: led.id, name: led.name, archived: true },
    ]),
  );
  expect(before.blockers.ledProjects).toHaveLength(2);
  await pool.query(
    `with personal as (
       insert into saved_view (project_id, owner_id, name, shared, view_type, filter, display, time_zone, updated_by)
       values ($1, $2, 'Personal view', false, 'allTasks', '[]', '{}', 'UTC', $2) returning id
     )
     insert into favorite (user_id, view_id, position) select $2, id, 0 from personal`,
    [team.id, ownerId],
  );
  const after = answered(await preview(workspace, team.key, admin));
  expect({ ...after, token: before.token }).toEqual(before);
  expect(after.removesPersonalViewsAndFavorites).toBe(true);
});

function endpoint({ id, identifier, title }: Task) {
  return { id, identifier, title };
}

function visibleBytes(sent: Sent) {
  answered(sent);
  return sent.text
    .replace(/"token":"[^"]+"/, '"token":"opaque"')
    .replace(
      /"requiresWorkspaceOwnerReview":(?:true|false)/,
      '"requiresWorkspaceOwnerReview":false',
    );
}

test("cross-team parent and dependency links are directed, including finished and archived tasks", async () => {
  const { workspace, admin, team, other, addTask } = await setup();
  const manager = await person(workspace, "manager");
  await setMember(workspace, team.key, manager.id, "admin");
  expect(
    (await changeVisibility(workspace, admin, other.key, "public")).status,
  ).toBe(200);
  const open = await addTask(team, "Open");
  const child = await addTask(team, "Child");
  const done = await statusIdOf(workspace, other.key, "completed");
  const outside = await addTask(other, "Completed outside", { statusId: done });
  const outsideChild = await addTask(other, "External child", {
    parentId: open.id,
  });
  await act(workspace, admin, "PATCH", `/api/v1/tasks/${child.id}`, {
    parentId: outside.id,
  });
  expect((await link(workspace, admin, child.id, outside.id)).status).toBe(201);
  expect((await link(workspace, admin, outside.id, open.id)).status).toBe(201);
  expect((await taskAction(workspace, admin, child.id, "archive")).status).toBe(
    200,
  );
  const read = () => preview(workspace, team.key, manager.credentials);
  const baseline = await read();
  expect(answered(baseline).blockers).toEqual({
    taskLinks: expect.arrayContaining([
      { kind: "parent", from: endpoint(child), to: endpoint(outside) },
      { kind: "parent", from: endpoint(outsideChild), to: endpoint(open) },
      { kind: "dependency", from: endpoint(outside), to: endpoint(child) },
      { kind: "dependency", from: endpoint(open), to: endpoint(outside) },
    ]),
    readableTaskLinkCount: 4,
    requiresWorkspaceOwnerReview: false,
    ledProjects: [],
  });
  const hiddenTeam = await createProject(workspace, admin, "SIDE");
  const hiddenParent = await addTask(hiddenTeam, "Hidden parent");
  const hiddenChild = await addTask(hiddenTeam, "Hidden child", {
    parentId: child.id,
  });
  const withHiddenTasks = await read();
  expect(answered(withHiddenTasks).blockers.requiresWorkspaceOwnerReview).toBe(
    true,
  );
  expect(visibleBytes(withHiddenTasks)).toBe(visibleBytes(baseline));
  expect((await link(workspace, admin, open.id, hiddenParent.id)).status).toBe(
    201,
  );
  expect((await link(workspace, admin, hiddenChild.id, open.id)).status).toBe(
    201,
  );
  const withMoreHidden = await read();
  expect(visibleBytes(withMoreHidden)).toBe(visibleBytes(withHiddenTasks));
  const hiddenAnswer = answered(withMoreHidden);
  expect(hiddenAnswer.blockers.requiresWorkspaceOwnerReview).toBe(true);
  expect(hiddenAnswer.token.length).toBe(answered(baseline).token.length);
  expect(
    answered(await preview(workspace, team.key, admin)).blockers,
  ).toMatchObject({
    readableTaskLinkCount: 7,
    requiresWorkspaceOwnerReview: false,
  });
  await setMember(workspace, hiddenTeam.key, manager.id, "admin");
  await setMember(workspace, team.key, manager.id, "member");
  const fromOtherSide = answered(
    await preview(workspace, hiddenTeam.key, manager.credentials),
  );
  expect(fromOtherSide.blockers.readableTaskLinkCount).toBe(3);
  await act(
    workspace,
    admin,
    "DELETE",
    `/api/v1/teams/${team.key}/members/${manager.id}`,
  );
  const hiddenFromOtherSide = answered(
    await preview(workspace, hiddenTeam.key, manager.credentials),
  );
  expect(hiddenFromOtherSide.blockers).toEqual({
    taskLinks: [],
    readableTaskLinkCount: 0,
    requiresWorkspaceOwnerReview: true,
    ledProjects: [],
  });
});

test("a concurrent write leaves counts and task links in the same snapshot", async () => {
  const { workspace, admin, ownerId, team, other, addTask } = await setup();
  const own = await addTask(team, "Inside");
  const outside = await addTask(other, "Outside");
  const barrier = holdQuery(
    workspace,
    (query) => query.includes("edges(kind, edge_id"),
    pg.Client.prototype,
  );
  const inFlight = preview(workspace, team.key, admin);
  settledBeforeTeardown(inFlight);
  await barrier.queried;
  try {
    await workspace.pool.query(
      `with archived as (update task set archived_at = now() where id = $1 returning id)
       insert into dependency (blocker_id, blocked_id, created_by_id) select id, $2, $3 from archived`,
      [own.id, outside.id, ownerId],
    );
  } finally {
    barrier.resume();
  }
  expect(answered(await inFlight)).toMatchObject({
    counts: { openTasks: 1, archivedTasks: 0 },
    blockers: { readableTaskLinkCount: 0 },
  });
  expect(answered(await preview(workspace, team.key, admin))).toMatchObject({
    counts: { openTasks: 0, archivedTasks: 1 },
    blockers: { readableTaskLinkCount: 1 },
  });
});

function validates(
  workspace: Workspace,
  actorId: ActorId,
  teamId: ProjectId,
  token: string,
) {
  return database(workspace.pool).transaction((tx) =>
    matchesTeamDeletionPreview(tx, actorId, teamId, token, secretKey),
  );
}

test("the preview lists only 50 readable pairs and the token includes the rest", async () => {
  const { workspace, admin, ownerId, team, other, addTask } = await setup();
  const own = await addTask(team, "Inside");
  const statusId = await statusIdOf(workspace, other.key, "unstarted");
  await workspace.pool.query(
    `with aliases as (
       insert into task_alias (project_id, number, task_id)
       select $1, n, uuidv7() from generate_series(1, 51) n returning *
     ), tasks as (
       insert into task (id, project_id, number, title, status_id, creator_id)
       select task_id, project_id, number, 'Outside ' || number, $2, $3 from aliases returning id
     )
     insert into dependency (blocker_id, blocked_id, created_by_id) select $4, id, $3 from tasks`,
    [other.id, statusId, ownerId, own.id],
  );
  const sent = await preview(workspace, team.key, admin);
  const { blockers, token } = answered(sent);
  expect(blockers.readableTaskLinkCount).toBe(51);
  expect(blockers.taskLinks).toHaveLength(50);
  expect(await validates(workspace, ownerId, team.id, token)).toBe(true);
  await workspace.pool.query(
    "update task set title = 'Renamed' where project_id = $1 and not (id = any($2::uuid[]))",
    [other.id, blockers.taskLinks.map((edge) => edge.to.id)],
  );
  expect(visibleBytes(await preview(workspace, team.key, admin))).toBe(
    visibleBytes(sent),
  );
  expect(await validates(workspace, ownerId, team.id, token)).toBe(false);
});

type Setup = Awaited<ReturnType<typeof setup>>;
type Changed = { callerId?: ActorId; teamId?: ProjectId; token?: string };
type TokenCase = {
  field: string;
  prepare?: (setup: Setup) => Promise<() => Promise<void>>;
  change?: (setup: Setup, token: string) => Promise<Changed | undefined>;
};

const tokenCases: TokenCase[] = [
  {
    field: "caller",
    async change({ workspace }) {
      const owner = await addUser(workspace, "second-owner", "admin");
      return { callerId: ActorId.parse(owner.id) };
    },
  },
  {
    field: "team ID",
    async change({ workspace, admin, team }) {
      const twin = await createProject(workspace, admin, "NEW");
      await act(workspace, admin, "PATCH", `/api/v1/teams/${team.key}`, {
        key: "OLD",
      });
      await workspace.pool.query(
        `with reserved as (update project_key set project_id = $1 where key = $2 returning key)
         update project set key = reserved.key, name = $3 from reserved where id = $1`,
        [twin.id, team.key, team.name],
      );
      return { teamId: twin.id };
    },
  },
  {
    field: "name",
    async change({ workspace, admin, team }) {
      await act(workspace, admin, "PATCH", `/api/v1/teams/${team.key}`, {
        name: "Renamed team",
      });
      return undefined;
    },
  },
  {
    field: "key",
    async change({ workspace, admin, team }) {
      await act(workspace, admin, "PATCH", `/api/v1/teams/${team.key}`, {
        key: "NEW",
      });
      expect(answered(await preview(workspace, team.key, admin)).team.key).toBe(
        "NEW",
      );
      return undefined;
    },
  },
  {
    field: "visibility",
    async change({ workspace, admin, team }) {
      expect(
        (await changeVisibility(workspace, admin, team.key, "public")).status,
      ).toBe(200);
      return undefined;
    },
  },
  {
    field: "deletion generation",
    async change({ workspace, team }) {
      await workspace.pool.query(
        "update project set deletion_generation = deletion_generation + 1 where id = $1",
        [team.id],
      );
      return undefined;
    },
  },
  {
    field: "counts",
    async change({ addTask, team }) {
      await addTask(team, "New task");
      return undefined;
    },
  },
  {
    field: "cross-team task links",
    async prepare({ workspace, admin, addTask, team, other }) {
      const inside = await addTask(team, "Inside");
      const outside = await addTask(other, "Outside");
      return async () => {
        expect(
          (await link(workspace, admin, inside.id, outside.id)).status,
        ).toBe(201);
      };
    },
  },
  {
    field: "hidden task links while review is already required",
    async prepare({ workspace, admin, addTask, team, other }) {
      const manager = await person(workspace, "manager");
      await setMember(workspace, team.key, manager.id, "admin");
      const inside = await addTask(team, "Inside");
      const outside = await addTask(other, "Outside");
      const second = await addTask(other, "Second");
      expect((await link(workspace, admin, inside.id, outside.id)).status).toBe(
        201,
      );
      return async () => {
        const baseline = await preview(
          workspace,
          team.key,
          manager.credentials,
        );
        const before = answered(baseline);
        expect(before.blockers.requiresWorkspaceOwnerReview).toBe(true);
        expect(
          (await link(workspace, admin, inside.id, second.id)).status,
        ).toBe(201);
        const after = await preview(workspace, team.key, manager.credentials);
        expect(visibleBytes(after)).toBe(visibleBytes(baseline));
        expect(
          await validates(
            workspace,
            ActorId.parse(manager.id),
            team.id,
            before.token,
          ),
        ).toBe(false);
      };
    },
  },
  {
    field: "led project blockers",
    async prepare({ workspace, admin, team }) {
      const api = outcomes(workspace, admin);
      const item = result(
        await api.create({ leadTeamId: team.id, name: "Delivery" }),
        201,
      );
      return async () => {
        result(await api.archive(item.id));
      };
    },
  },
  {
    field: "token integrity",
    async change(_setup, token) {
      return { token: (token.startsWith("a") ? "b" : "a") + token.slice(1) };
    },
  },
];

test.each(tokenCases)(
  "the token becomes invalid when $field changes",
  async ({ prepare, change }) => {
    const fixture = await setup();
    const { workspace, admin, ownerId, team, other, addTask } = fixture;
    const update = await prepare?.(fixture);
    const { token } = answered(await preview(workspace, team.key, admin));
    expect(await validates(workspace, ownerId, team.id, token)).toBe(true);
    await addTask(other, "Unrelated task");
    expect(await validates(workspace, ownerId, team.id, token)).toBe(true);
    await update?.();
    const changed = await change?.(fixture, token);
    expect(
      await validates(
        workspace,
        changed?.callerId ?? ownerId,
        changed?.teamId ?? team.id,
        changed?.token ?? token,
      ),
    ).toBe(false);
  },
);

test.runIf(process.env.MEASURE_TEAM_DELETION_PREVIEW === "1")(
  "measures the preview for 20,000 tasks and 100,000 comments",
  async () => {
    const { workspace, admin, ownerId, team, other, addTask } = await setup();
    const outside = await addTask(other, "Outside blocker");
    const statusId = await statusIdOf(workspace, team.key, "unstarted");
    await workspace.pool.query(
      `with aliases as (
         insert into task_alias (project_id, number, task_id)
         select $1, n, uuidv7() from generate_series(1, 20000) n returning *
       ), tasks as (
         insert into task (id, project_id, number, title, description, status_id, creator_id)
         select task_id, project_id, number, 'Task ' || number, repeat('Description ', 20), $2, $3
         from aliases returning id, number
       ), links as (
         insert into dependency (blocker_id, blocked_id, created_by_id)
         select $4, id, $3 from tasks where number <= 52
       )
       insert into comment (task_id, author_id, author_kind, type, body)
       select id, $3, 'human', 'comment', repeat('Comment ', 30)
       from tasks cross join generate_series(1, 5)`,
      [team.id, statusId, ownerId, outside.id],
    );
    await workspace.pool.query(
      "analyze task; analyze dependency; analyze comment",
    );
    const measure = async () => {
      const start = performance.now();
      const sent = await preview(workspace, team.key, admin);
      const elapsed = performance.now() - start;
      expect(answered(sent)).toMatchObject({
        counts: { openTasks: 20_000, comments: 100_000 },
        blockers: { readableTaskLinkCount: 52 },
      });
      return elapsed;
    };
    await measure();
    const times: number[] = [];
    for (let run = 0; run < 5; run += 1) times.push(await measure());
    process.stdout.write(
      `Request times (ms): ${times.map((time) => time.toFixed(1)).join(", ")}\n`,
    );

    using requests = vi.spyOn(pg.Client.prototype, "query");
    await measure();
    const calls: ReadonlyArray<readonly unknown[]> = requests.mock.calls;
    const statements = calls.flatMap(([config, parameters]) =>
      config &&
      typeof config === "object" &&
      "text" in config &&
      typeof config.text === "string" &&
      config.text.includes("with own_tasks as materialized") &&
      Array.isArray(parameters)
        ? [{ text: config.text, parameters }]
        : [],
    );
    expect(statements).toHaveLength(2);
    for (const { text, parameters } of statements) {
      const plan = await workspace.pool.query<{ "QUERY PLAN": string }>(
        `explain (analyze, buffers) ${text}`,
        parameters,
      );
      process.stdout.write(
        `${plan.rows.map((row) => row["QUERY PLAN"]).join("\n")}\n`,
      );
    }
  },
  30_000,
);
