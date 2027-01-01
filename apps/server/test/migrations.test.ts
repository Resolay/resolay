import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Agent, EventsPage } from "@resolay/schema";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { expect, test } from "vitest";
import { base62Length, sha256 } from "../src/auth/secrets.ts";
import { failureLimits } from "../src/auth/throttle.ts";
import { one } from "../src/db/client.ts";
import { runAdminCommand } from "./admin-run.ts";
import { appFor, type Credentials, send, session } from "./client.ts";
import { createDatabase, type TestDatabase } from "./database.ts";
import {
  addUser,
  adminId,
  adminPassword,
  createProject,
  memberPassword,
  oauthRefused,
  requestToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { migrationsFolder, migrationsUpTo } from "./migrations-folder.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import {
  commentOn,
  listTasks,
  newTask,
  patchTask,
  person,
  refused,
  statusIdOf,
  written,
} from "./task-fixtures.ts";

test("the duplicate migration restores the lock timeout for later migrations", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0074_team_description"),
  });
  const migration = readFileSync(
    join(migrationsFolder, "0075_task_duplicate.sql"),
    "utf8",
  );
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '4s'`);
    const timeout = async () => (await tx.execute(sql`SHOW lock_timeout`)).rows;
    const before = await timeout();
    await tx.execute(sql.raw(migration));
    expect(await timeout()).toEqual(before);
  });
});

test("the task relation migration restores lock timeout and works alongside older task writes", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0075_task_duplicate"),
  });
  const migration = readFileSync(
    join(migrationsFolder, "0076_task_relation.sql"),
    "utf8",
  );
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '4s'`);
    const timeout = async () => (await tx.execute(sql`SHOW lock_timeout`)).rows;
    const before = await timeout();
    await tx.execute(sql.raw(migration));
    expect(await timeout()).toEqual(before);
  });
  const {
    rows: [creator],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada') RETURNING id",
  );
  const teamId = randomUUID();
  await pool.query(
    "INSERT INTO project_key (key, project_id) VALUES ('ENG', $1)",
    [teamId],
  );
  await pool.query(
    "INSERT INTO project (id, key, name, next_number) VALUES ($1, 'ENG', 'Eng', 3)",
    [teamId],
  );
  const {
    rows: [status],
  } = await pool.query<{ id: string }>(
    "INSERT INTO status (project_id, name, type, color, position) VALUES ($1, 'Todo', 'unstarted', '#82868e', 0) RETURNING id",
    [teamId],
  );
  const { rows: tasks } = await pool.query<{ id: string }>(
    `WITH aliases AS (
      INSERT INTO task_alias (project_id, number, task_id)
      VALUES ($1, 1, uuidv7()), ($1, 2, uuidv7()) RETURNING *
    )
    INSERT INTO task (id, project_id, number, title, status_id, creator_id)
    SELECT task_id, project_id, number, 'Task ' || number, $2, $3 FROM aliases
    RETURNING id`,
    [teamId, status?.id, creator?.id],
  );
  const [first = "", second = ""] = tasks.map((r) => r.id).sort();
  await pool.query(
    "INSERT INTO task_relation (task_a, task_b, created_by_id) VALUES ($1, $2, $3)",
    [first, second, creator?.id],
  );
  await expect(
    pool.query(
      "INSERT INTO task_relation (task_a, task_b, created_by_id) VALUES ($1, $2, $3)",
      [second, first, creator?.id],
    ),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "task_relation_ordered",
  });
  await pool.query("DELETE FROM task WHERE id = $1", [first]);
  expect((await pool.query("SELECT * FROM task_relation")).rows).toEqual([]);
});

test("the team audit migration preserves released audit records and admits only known actions", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, { migrationsFolder: migrationsUpTo("0067_view_display") });
  const add = (actions: string[]) =>
    pool.query(
      "INSERT INTO auth_audit (action, outcome, detail) SELECT action, 'success', jsonb_build_object('source', 'test') FROM unnest($1::text[]) AS action",
      [actions],
    );
  const list = async () =>
    (await pool.query("SELECT * FROM auth_audit ORDER BY id")).rows;
  await add(["login", "teamVisibilityChange", "githubDisconnect"]);
  const before = await list();
  const actions = ["teamDelete", "teamRestore", "teamPurge"];
  await expect(add(actions)).rejects.toMatchObject({ code: "23514" });
  await migrate(db, { migrationsFolder });
  expect(await list()).toEqual(before);
  await add(actions);
  expect((await list()).slice(3).map(({ action }) => action)).toEqual(actions);
  await expect(add(["teamUnknown"])).rejects.toMatchObject({
    code: "23514",
    constraint: "auth_audit_known_action",
  });
});

const rateLimitBucketTable = readFileSync(
  join(migrationsFolder, "0026_rate_limit_bucket.sql"),
  "utf8",
);
const knownBrowserTable = readFileSync(
  join(migrationsFolder, "0048_known_browser.sql"),
  "utf8",
);

const pullRequestTables = readFileSync(
  join(migrationsFolder, "0045_pull_request_links.sql"),
  "utf8",
);

const [githubAppTable = "", githubRepositoryTable = ""] = readFileSync(
  join(migrationsFolder, "0050_github_connection.sql"),
  "utf8",
).split("--> statement-breakpoint");
const pullRequestDetailColumns = readFileSync(
  join(migrationsFolder, "0052_github_reader.sql"),
  "utf8",
);

async function databaseOfThePreviousReleaseServedByThisOne(lastTag: string) {
  const previous = await createDatabase("empty");
  await migrate(drizzle({ client: previous.pool }), {
    migrationsFolder: migrationsUpTo(lastTag),
  });
  await previous.pool.query(rateLimitBucketTable);
  await previous.pool.query(pullRequestTables);
  await previous.pool.query(githubAppTable);
  await previous.pool.query(githubRepositoryTable);
  await previous.pool.query(pullRequestDetailColumns);
  await previous.pool.query(
    "ALTER TABLE pull_request ADD COLUMN merged_into_default boolean",
  );
  await previous.pool.query(
    "ALTER TABLE task ADD COLUMN outcome_id uuid, ADD COLUMN pull_request_stage text, ADD COLUMN status_since timestamptz NOT NULL DEFAULT now(), ADD COLUMN holder_since timestamptz, ADD COLUMN awaits_holder boolean NOT NULL DEFAULT false, ADD COLUMN manual_key numeric(28, 0)",
  );
  await previous.pool.query(
    "ALTER TABLE comment ADD COLUMN resolved_by_id uuid, ADD COLUMN resolved_at timestamptz",
  );
  await previous.pool.query(
    "CREATE TABLE team_pull_request_status (project_id uuid, stage text, status_id uuid)",
  );
  await previous.pool.query(
    "CREATE TABLE outcome_team (outcome_id uuid, team_id uuid)",
  );
  await previous.pool.query(
    "ALTER TABLE app_user ADD COLUMN email_trusted boolean, ADD COLUMN owner boolean NOT NULL DEFAULT false",
  );
  await previous.pool.query(
    "ALTER TABLE web_session ADD COLUMN opened_with text, ADD COLUMN ends_at timestamptz NOT NULL DEFAULT now() + interval '30 days'",
  );
  await previous.pool.query(
    "ALTER TABLE project ADD COLUMN visibility text NOT NULL DEFAULT 'private', ADD COLUMN merged_default_only boolean NOT NULL DEFAULT false",
  );
  await previous.pool.query("ALTER TABLE project ADD COLUMN description text");
  await previous.pool.query(
    readFileSync(join(migrationsFolder, "0068_project_deletion.sql"), "utf8"),
  );
  await previous.pool.query(
    "ALTER TABLE event ADD COLUMN team_public boolean NOT NULL DEFAULT false",
  );
  await previous.pool.query(
    "ALTER TABLE webhook_subscription RENAME COLUMN filter TO event_filter",
  );
  await previous.pool.query(
    "ALTER TABLE webhook_subscription ADD COLUMN resource text NOT NULL DEFAULT 'legacy', ADD COLUMN team_id uuid",
  );
  await previous.pool.query(knownBrowserTable);
  return previous;
}

async function setUpOlderWorkspace(older: TestDatabase) {
  await older.pool.query(
    "ALTER TABLE workspace ADD COLUMN restore_generation uuid",
  );
  const workspace = await setUpWorkspace(older);
  await older.pool.query(
    "ALTER TABLE workspace DROP COLUMN restore_generation",
  );
  return workspace;
}

async function dropTheColumnsOfLaterReleases({ pool }: TestDatabase) {
  await pool.query("DROP TABLE rate_limit_bucket");
  await pool.query("DROP TABLE task_pull_request, pull_request");
  await pool.query("DROP TABLE github_repository, github_app");
  await pool.query(
    "ALTER TABLE task DROP COLUMN outcome_id, DROP COLUMN pull_request_stage, DROP COLUMN status_since, DROP COLUMN holder_since, DROP COLUMN awaits_holder, DROP COLUMN manual_key",
  );
  await pool.query(
    "ALTER TABLE comment DROP COLUMN resolved_by_id, DROP COLUMN resolved_at",
  );
  await pool.query("DROP TABLE team_pull_request_status, outcome_team");
  await pool.query(
    "ALTER TABLE app_user DROP COLUMN email_trusted, DROP COLUMN owner",
  );
  await pool.query(
    "ALTER TABLE web_session DROP COLUMN opened_with, DROP COLUMN ends_at",
  );
  await pool.query(
    `ALTER TABLE project DROP COLUMN visibility, DROP COLUMN merged_default_only,
      DROP COLUMN description,
      DROP COLUMN deleted_at, DROP COLUMN deletion_deadline, DROP COLUMN removal_started_at,
      DROP COLUMN removal_finished_at, DROP COLUMN deletion_generation, DROP COLUMN skip_delivery_through_seq`,
  );
  await pool.query("ALTER TABLE event DROP COLUMN team_public");
  await pool.query(
    "ALTER TABLE webhook_subscription DROP COLUMN resource, DROP COLUMN team_id",
  );
  await pool.query(
    "ALTER TABLE webhook_subscription RENAME COLUMN event_filter TO filter",
  );
  await pool.query("DROP TABLE known_browser");
}

async function migrateToThisRelease(previous: TestDatabase): Promise<void> {
  await dropTheColumnsOfLaterReleases(previous);
  await migrate(drizzle({ client: previous.pool }), { migrationsFolder });
}

async function acceptAuditRowsOfThisRelease({ pool }: TestDatabase) {
  await pool.query(
    "ALTER TABLE auth_audit ADD COLUMN actor_id uuid, ADD COLUMN user_agent text",
  );
}

async function restorePreviousAuditColumns({ pool }: TestDatabase) {
  await pool.query(
    "ALTER TABLE auth_audit DROP COLUMN actor_id, DROP COLUMN user_agent",
  );
}

test("the journal lists every SQL migration in order with increasing timestamps", () => {
  const { entries } = JSON.parse(
    readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8"),
  ) as { entries: { tag: string; when: number }[] };
  const files = readdirSync(migrationsFolder)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  expect(entries.map(({ tag }) => `${tag}.sql`)).toEqual(files);
  const notLater = entries.filter(
    ({ when }, index) => when <= (entries[index - 1]?.when ?? 0),
  );
  expect(notLater.map((entry) => entry.tag)).toEqual([]);
});

test("the projects migration gives every stored webhook filter an empty projectIds", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0003_single_sign_on"),
  });
  const {
    rows: [owner],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('system', 'system', 'System') RETURNING id",
  );
  await pool.query(
    `INSERT INTO webhook_subscription (owner_id, url, filter, signing_secret, fanout_seq)
     VALUES ($1, 'https://hooks.example.test/', '{"types": ["actor.*"]}', '\\x00', 0)`,
    [owner?.id],
  );

  await migrate(db, { migrationsFolder: migrationsUpTo("0004_projects") });

  const { rows } = await pool.query<{ filter: unknown }>(
    "SELECT filter FROM webhook_subscription",
  );
  expect(rows).toEqual([{ filter: { types: ["actor.*"], projectIds: [] } }]);
});

test("the agent events migration records each webhook owner's kind", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, { migrationsFolder: migrationsUpTo("0008_agents") });
  const {
    rows: [owner],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('system', 'system', 'System') RETURNING id",
  );
  await pool.query(
    `INSERT INTO webhook_subscription (owner_id, url, filter, signing_secret, fanout_seq)
     VALUES ($1, 'https://hooks.example.test/', '{"types": [], "projectIds": []}', '\\x00', 0)`,
    [owner?.id],
  );

  await migrate(db, { migrationsFolder });

  const { rows } = await pool.query<{ owner_kind: string }>(
    "SELECT owner_kind FROM webhook_subscription",
  );
  expect(rows).toEqual([
    {
      owner_kind: "system",
    },
  ]);
});

test("the task identity migration reserves every existing project key, registers every existing task number, and gives listed blockers and children their project", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, { migrationsFolder: migrationsUpTo("0006_task_graph") });
  const {
    rows: [creator],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('system', 'system', 'System') RETURNING id",
  );
  const {
    rows: [project],
  } = await pool.query<{ id: string }>(
    "INSERT INTO project (key, name, next_number) VALUES ('ENG', 'Eng', 3) RETURNING id",
  );
  const {
    rows: [status],
  } = await pool.query<{ id: string }>(
    "INSERT INTO status (project_id, name, type, color, position) VALUES ($1, 'Backlog', 'backlog', '#bec2c8', 0) RETURNING id",
    [project?.id],
  );
  const { rows: tasks } = await pool.query<{ id: string }>(
    "INSERT INTO task (project_id, number, title, status_id, creator_id) VALUES ($1, 1, 'One', $2, $3), ($1, 2, 'Two', $2, $3) RETURNING id",
    [project?.id, status?.id, creator?.id],
  );
  const listed = (index: number) => ({
    id: tasks[index]?.id,
    identifier: `ENG-${index + 1}`,
    statusType: "completed",
  });
  await pool.query(
    `INSERT INTO event (seq, type, actor_id, actor_kind, subject_type, subject_id, task_id, project_id, data) VALUES
     (1, 'task.unblocked', $1, 'system', 'task', $2, $2, $3, $4),
     (2, 'task.children_resolved', $1, 'system', 'task', $2, $2, $3, $5)`,
    [
      creator?.id,
      tasks[0]?.id,
      project?.id,
      JSON.stringify({ blockers: [listed(1), listed(0)] }),
      JSON.stringify({ children: [listed(1)] }),
    ],
  );

  await migrate(db, { migrationsFolder });

  const events = await pool.query("SELECT data FROM event ORDER BY seq");
  const withProject = (index: number) => ({
    ...listed(index),
    projectId: project?.id,
  });
  expect(events.rows.map((row) => row.data)).toEqual([
    { blockers: [withProject(1), withProject(0)] },
    { children: [withProject(1)] },
  ]);

  const keys = await pool.query("SELECT key, project_id FROM project_key");
  expect(keys.rows).toEqual([{ key: "ENG", project_id: project?.id }]);
  const places = await pool.query(
    "SELECT number, task_id FROM task_alias ORDER BY number",
  );
  expect(places.rows).toEqual([
    { number: 1, task_id: tasks[0]?.id },
    { number: 2, task_id: tasks[1]?.id },
  ]);
});

test("the agents migration makes every existing token a personal token and gives the actor of every stored member event a null ownerId", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, { migrationsFolder: migrationsUpTo("0007_task_identity") });
  const {
    rows: [person],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada') RETURNING id",
  );
  await pool.query(
    "INSERT INTO app_user (actor_id, email, role) VALUES ($1, 'ada@example.test', 'admin')",
    [person?.id],
  );
  await pool.query(
    "INSERT INTO api_token (actor_id, name, prefix, hash, scopes) VALUES ($1, 'cli', 'shown', '\\x01', '{read}')",
    [person?.id],
  );
  const {
    rows: [project],
  } = await pool.query<{ id: string }>(
    "INSERT INTO project_key (key, project_id) VALUES ('ENG', uuidv7()) RETURNING project_id AS id",
  );
  await pool.query(
    "INSERT INTO project (id, key, name, next_number) VALUES ($1, 'ENG', 'Eng', 1)",
    [project?.id],
  );
  const member = {
    id: person?.id,
    kind: "human",
    handle: "ada",
    displayName: "Ada",
    deactivatedAt: null,
  };
  await pool.query(
    `INSERT INTO event (seq, type, actor_id, actor_kind, subject_type, subject_id, project_id, data) VALUES
     (1, 'project.member_added', $1, 'human', 'project', $2, $2, $3),
     (2, 'project.member_updated', $1, 'human', 'project', $2, $2, $4)`,
    [
      person?.id,
      project?.id,
      JSON.stringify({ object: { actor: member, role: "member" } }),
      JSON.stringify({
        object: { actor: member, role: "admin" },
        previous: { role: "member" },
      }),
    ],
  );

  await migrate(db, { migrationsFolder });

  const tokens = await pool.query("SELECT kind FROM api_token");
  expect(tokens.rows).toEqual([{ kind: "human" }]);
  const events = await pool.query("SELECT data FROM event ORDER BY seq");
  const withOwner = { ...member, ownerId: null };
  expect(events.rows.map((row) => row.data)).toEqual([
    { object: { actor: withOwner, role: "member" } },
    {
      object: { actor: withOwner, role: "admin" },
      previous: { role: "member" },
    },
  ]);
});

test("the client credentials migration deletes agent tokens, gives each existing agent a client ID and a client secret hash, and adds both client fields to the agent in stored events", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, { migrationsFolder: migrationsUpTo("0011_chat_ping") });
  const {
    rows: [owner],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'mia', 'Mia') RETURNING id",
  );
  await pool.query(
    "INSERT INTO app_user (actor_id, email, role) VALUES ($1, 'mia@example.test', 'member')",
    [owner?.id],
  );
  const {
    rows: [coder],
  } = await pool.query<{ id: string; created_at: Date }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('agent', 'coder', 'Coder') RETURNING id, created_at",
  );
  await pool.query("INSERT INTO agent (actor_id, owner_id) VALUES ($1, $2)", [
    coder?.id,
    owner?.id,
  ]);
  await pool.query(
    `INSERT INTO api_token (actor_id, kind, name, prefix, hash, scopes) VALUES
     ($1, 'human', 'cli', 'shown', '\\x01', '{read}'),
     ($2, 'agent', 'ci', 'shown', '\\x02', '{read}')`,
    [owner?.id, coder?.id],
  );
  const stored = {
    id: coder?.id,
    kind: "agent",
    handle: "coder",
    displayName: "Coder",
    description: "",
    ownerId: owner?.id,
    createdAt: coder?.created_at.toISOString(),
    deactivatedAt: null,
  };
  await pool.query(
    `INSERT INTO event (seq, type, actor_id, actor_kind, subject_type, subject_id, data)
     VALUES (1, 'actor.created', $1, 'human', 'actor', $2, $3)`,
    [owner?.id, coder?.id, JSON.stringify({ object: stored })],
  );

  await migrate(db, { migrationsFolder });

  const tokens = await pool.query("SELECT kind, name FROM api_token");
  expect(tokens.rows).toEqual([{ kind: "human", name: "cli" }]);
  const { rows: agents } = await pool.query<{
    client_id: string;
    client_secret_hash: Buffer;
    client_secret_created_at: Date;
  }>(
    "SELECT client_id, client_secret_hash, client_secret_created_at FROM agent",
  );
  expect(agents).toHaveLength(1);
  const [migrated] = agents;
  expect(migrated?.client_id).toMatch(/^[0-9a-f]{32}$/);
  expect(migrated?.client_secret_hash).toHaveLength(32);
  const events = await pool.query("SELECT data FROM event");
  expect(events.rows.map((row) => Agent.parse(row.data.object))).toEqual([
    {
      ...stored,
      clientId: migrated?.client_id,
      clientSecretCreatedAt: migrated?.client_secret_created_at.toISOString(),
    },
  ]);
});

test("the task list filters migration indexes tasks by creator and assignee, and changes and comments by author and time, and a database written by the previous release then lists by creator and activity", async () => {
  const previous =
    await databaseOfThePreviousReleaseServedByThisOne("0015_web_push");
  await acceptAuditRowsOfThisRelease(previous);
  const workspace = await setUpOlderWorkspace(previous);
  const ada = await person(workspace, "ada");
  const eng = await createProject(workspace, workspace.admin, "ENG");
  await setMember(workspace, "ENG", ada.id);
  const created = await newTask(workspace, ada.credentials, {
    projectId: eng.id,
    title: "Created by Ada",
  });
  const assigned = await newTask(workspace, workspace.admin, {
    projectId: eng.id,
    title: "Assigned to Ada",
    assigneeId: ada.id,
  });
  written(
    await patchTask(workspace, workspace.admin, assigned.identifier, {
      statusId: await statusIdOf(workspace, "ENG", "started"),
    }),
  );
  const commented = await newTask(workspace, workspace.admin, {
    projectId: eng.id,
    title: "Commented on by Ada",
  });
  const comment = await commentOn(
    workspace,
    ada.credentials,
    commented.identifier,
    "Seen.",
  );
  await restorePreviousAuditColumns(previous);

  await migrateToThisRelease(previous);

  const indexes = await previous.pool.query(
    "SELECT indexname, indexdef FROM pg_indexes WHERE indexname IN ('task_creator', 'task_assignee', 'task_change_actor', 'comment_author') ORDER BY indexname",
  );
  expect(indexes.rows).toEqual([
    {
      indexname: "comment_author",
      indexdef:
        "CREATE INDEX comment_author ON public.comment USING btree (author_id, created_at)",
    },
    {
      indexname: "task_assignee",
      indexdef:
        "CREATE INDEX task_assignee ON public.task USING btree (assignee_id) WHERE (assignee_id IS NOT NULL)",
    },
    {
      indexname: "task_change_actor",
      indexdef:
        "CREATE INDEX task_change_actor ON public.task_change USING btree (actor_id, created_at)",
    },
    {
      indexname: "task_creator",
      indexdef:
        "CREATE INDEX task_creator ON public.task USING btree (creator_id)",
    },
  ]);
  const listed = async (query: string) =>
    (await listTasks(workspace, ada.credentials, query)).data.map((task) => [
      task.title,
      task.myActivityAt,
    ]);
  expect(await listed("creator=me")).toEqual([["Created by Ada", undefined]]);
  const activity = await listed("activity=me&sort=-myActivityAt");
  expect(activity.map(([title]) => title)).toEqual([
    "Commented on by Ada",
    "Assigned to Ada",
    "Created by Ada",
  ]);
  expect(activity[0]?.[1]).toBe(comment.createdAt);
  expect(activity[2]?.[1]).toBe(created.createdAt);
});

test("the view preferences migration adds an empty table to a database written by the previous release, which then saves and reads view preferences", async () => {
  const previous = await databaseOfThePreviousReleaseServedByThisOne(
    "0016_task_list_filters",
  );
  await acceptAuditRowsOfThisRelease(previous);
  const workspace = await setUpOlderWorkspace(previous);
  const ada = await person(workspace, "ada");
  const eng = await createProject(workspace, workspace.admin, "ENG");
  await setMember(workspace, "ENG", ada.id);
  await newTask(workspace, ada.credentials, {
    projectId: eng.id,
    title: "Written by the previous release",
  });
  await restorePreviousAuditColumns(previous);

  await migrateToThisRelease(previous);

  const indexes = await previous.pool.query(
    "SELECT indexname FROM pg_indexes WHERE tablename = 'view_preferences' ORDER BY indexname",
  );
  expect(indexes.rows.map((row) => row.indexname)).toEqual([
    "view_preferences_pkey",
    "view_preferences_project_id",
    "view_preferences_scope",
    "view_preferences_user",
  ]);
  const stored = await previous.pool.query(
    "SELECT count(*)::int AS count FROM view_preferences",
  );
  expect(stored.rows).toEqual([{ count: 0 }]);
  const saved = await send(workspace.app, "POST", "/api/v1/view-preferences", {
    as: ada.credentials,
    body: {
      type: "workspace",
      viewType: "allTasks",
      project: "ENG",
      preferences: { layout: "board" },
    },
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(201);
  const read = await send(
    workspace.app,
    "GET",
    "/api/v1/view-preferences?viewType=allTasks&project=ENG",
    { as: workspace.admin },
  );
  expect(read.body).toEqual({ data: [saved.body] });
});

test("the status colors migration moves each status that still has its type's old default color to the new default, and keeps a chosen color and an old default on another type", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0017_view_preferences"),
  });
  const {
    rows: [project],
  } = await pool.query<{ id: string }>(
    "INSERT INTO project_key (key, project_id) VALUES ('ENG', uuidv7()) RETURNING project_id AS id",
  );
  await pool.query(
    "INSERT INTO project (id, key, name, next_number) VALUES ($1, 'ENG', 'Eng', 1)",
    [project?.id],
  );
  await pool.query(
    `INSERT INTO status (project_id, name, type, color, position) VALUES
     ($1, 'Backlog', 'backlog', '#bec2c8', 0),
     ($1, 'Todo', 'unstarted', '#e2e2e2', 1),
     ($1, 'In Progress', 'started', '#f2c94c', 2),
     ($1, 'Review', 'started', '#0e7397', 3),
     ($1, 'Done', 'completed', '#5e6ad2', 4),
     ($1, 'Shipped', 'completed', '#f2c94c', 5),
     ($1, 'Canceled', 'canceled', '#95a2b3', 6),
     ($1, 'Triage', 'triage', '#5e6ad2', 7)`,
    [project?.id],
  );

  await migrate(db, { migrationsFolder });

  const { rows } = await pool.query(
    "SELECT name, color FROM status ORDER BY position",
  );
  expect(rows).toEqual([
    { name: "Backlog", color: "#82868e" },
    { name: "Todo", color: "#82868e" },
    { name: "In Progress", color: "#ad8100" },
    { name: "Review", color: "#0e7397" },
    { name: "Done", color: "#2e9e52" },
    { name: "Shipped", color: "#f2c94c" },
    { name: "Canceled", color: "#82868e" },
    { name: "Triage", color: "#5e6ad2" },
  ]);
});

test.each([
  [{ localLogin: "admins", eventRetentionDays: 30 }, false],
  [{ localLogin: "all", eventRetentionDays: 30 }, true],
  [{ eventRetentionDays: 30 }, true],
])(
  "the password sign-in switch migration turns stored settings %j into passwordSignIn %s, drops localLogin, and keeps the other settings",
  async (settings, passwordSignIn) => {
    const { pool } = await createDatabase("empty");
    const db = drizzle({ client: pool });
    await migrate(db, {
      migrationsFolder: migrationsUpTo("0019_failure_limit_indexes"),
    });
    await pool.query(
      "INSERT INTO workspace (name, settings) VALUES ('Acme', $1)",
      [settings],
    );

    await migrate(db, { migrationsFolder });

    const { rows } = await pool.query<{ settings: unknown }>(
      "SELECT settings FROM workspace",
    );
    expect(rows).toEqual([
      { settings: { passwordSignIn, eventRetentionDays: 30 } },
    ]);
  },
);

test("the one identity per provider migration keeps every existing identity, counts the earliest of each person's identities at a provider, and refuses a new second one", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0021_failure_limit_address_index"),
  });
  const {
    rows: [person],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'mia', 'Mia') RETURNING id",
  );
  await pool.query(
    "INSERT INTO app_user (actor_id, email, role) VALUES ($1, 'mia@example.test', 'member')",
    [person?.id],
  );
  const {
    rows: [provider],
  } = await pool.query<{ id: string }>(
    "INSERT INTO identity_provider (slug, display_name, preset, protocol, config, email_trust, jit) VALUES ('corp', 'Corp', 'generic-oidc', 'oidc', '{}', 'claim', '{}') RETURNING id",
  );
  await pool.query(
    `INSERT INTO user_identity (user_id, provider_id, subject, linked_at) VALUES
       ($1, $2, 'later', '2026-02-01T00:00:00Z'),
       ($1, $2, 'earliest', '2026-01-01T00:00:00Z')`,
    [person?.id, provider?.id],
  );

  await migrate(db, { migrationsFolder });

  const { rows } = await pool.query(
    "SELECT subject, predates_one_per_provider FROM user_identity ORDER BY linked_at",
  );
  expect(rows).toEqual([
    { subject: "earliest", predates_one_per_provider: false },
    { subject: "later", predates_one_per_provider: true },
  ]);
  await expect(
    pool.query(
      "INSERT INTO user_identity (user_id, provider_id, subject) VALUES ($1, $2, 'new')",
      [person?.id, provider?.id],
    ),
  ).rejects.toThrow(/user_identity_one_per_provider/);
});

test("the SAML metadata revision migration keeps existing providers and their configuration", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0027_email_skipped_notifications"),
  });
  const config = { idpEntityId: "https://idp.example.test/saml" };
  const {
    rows: [provider],
  } = await pool.query<{ id: string }>(
    `INSERT INTO identity_provider (slug, display_name, preset, protocol, config, email_trust, jit)
     VALUES ('corp', 'Corp', 'generic-saml', 'saml', $1, 'never', '{}') RETURNING id`,
    [config],
  );

  await migrate(db, { migrationsFolder });

  const { rows } = await pool.query(
    "SELECT id, config, metadata_revision FROM identity_provider",
  );
  expect(rows).toEqual([{ id: provider?.id, config, metadata_revision: "0" }]);
});

async function previousAuditDatabase() {
  const { url, pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0022_one_identity_per_provider"),
  });
  const { rows: people } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada'), ('human', 'mia', 'Mia') RETURNING id",
  );
  const [ada = "", mia = ""] = people.map((row) => row.id);
  await pool.query(
    "INSERT INTO app_user (actor_id, email, role) VALUES ($1, 'ada@example.test', 'admin'), ($2, 'mia@example.test', 'member')",
    [ada, mia],
  );
  const insertRows = (rows: StoredAuditRow[]) =>
    pool.query(
      "INSERT INTO auth_audit (action, outcome, user_id, detail) SELECT action, outcome, user_id, detail FROM jsonb_to_recordset($1) AS row(action text, outcome text, user_id uuid, detail jsonb)",
      [JSON.stringify(rows)],
    );
  const storedRows = async () =>
    (
      await pool.query(
        "SELECT action, outcome, user_id, detail, to_jsonb(auth_audit) ? 'actor_id' AS has_actor_column, to_jsonb(auth_audit) ->> 'actor_id' AS actor_id FROM auth_audit ORDER BY id",
      )
    ).rows;
  return { url, pool, db, ada, mia, insertRows, storedRows };
}

type StoredAuditRow = {
  action: string;
  outcome: string;
  user_id: string | null;
  detail: Record<string, unknown>;
};

test("the audit log migration renames every stored action to its camelCase type, records as the actor of each successful row its by or else its user, never for a shell command, a failure, or a denial, moves by out of the detail, and keeps every row", async () => {
  const { db, ada, mia, insertRows, storedRows } =
    await previousAuditDatabase();
  const shell = { via: "shell" };
  const cases: [StoredAuditRow, string, string | null, object][] = [
    [
      {
        action: "setup",
        outcome: "success",
        user_id: ada,
        detail: { via: "setup-token" },
      },
      "setup",
      ada,
      { via: "setup-token" },
    ],
    [
      { action: "setup", outcome: "success", user_id: ada, detail: shell },
      "setup",
      null,
      shell,
    ],
    [
      {
        action: "login",
        outcome: "success",
        user_id: mia,
        detail: { email: "mia@example.test" },
      },
      "login",
      mia,
      { email: "mia@example.test" },
    ],
    [
      {
        action: "login",
        outcome: "failure",
        user_id: null,
        detail: { email: "nobody@example.test" },
      },
      "login",
      null,
      { email: "nobody@example.test" },
    ],
    [
      {
        action: "login",
        outcome: "denied",
        user_id: mia,
        detail: { email: "mia@example.test", reason: "deactivated" },
      },
      "login",
      null,
      { email: "mia@example.test", reason: "deactivated" },
    ],
    [
      {
        action: "invite-accept",
        outcome: "success",
        user_id: mia,
        detail: { inviteId: ada },
      },
      "inviteAccept",
      mia,
      { inviteId: ada },
    ],
    [
      {
        action: "admin-create",
        outcome: "success",
        user_id: mia,
        detail: shell,
      },
      "adminCreate",
      null,
      shell,
    ],
    [
      {
        action: "reset-password",
        outcome: "success",
        user_id: mia,
        detail: shell,
      },
      "resetPassword",
      null,
      shell,
    ],
    [
      {
        action: "set-policy",
        outcome: "success",
        user_id: ada,
        detail: { passwordSignIn: false },
      },
      "setPolicy",
      ada,
      { passwordSignIn: false },
    ],
    [
      {
        action: "transfer-break-glass",
        outcome: "success",
        user_id: mia,
        detail: { from: ada, via: "shell" },
      },
      "transferBreakGlass",
      null,
      { from: ada, via: "shell" },
    ],
    [
      {
        action: "break-glass",
        outcome: "success",
        user_id: ada,
        detail: shell,
      },
      "breakGlass",
      null,
      shell,
    ],
    [
      { action: "deactivate", outcome: "success", user_id: mia, detail: shell },
      "deactivate",
      null,
      shell,
    ],
    [
      {
        action: "user-update",
        outcome: "success",
        user_id: mia,
        detail: { by: ada, role: "admin" },
      },
      "userUpdate",
      ada,
      { role: "admin" },
    ],
    [
      {
        action: "sso-login",
        outcome: "success",
        user_id: mia,
        detail: { subject: "idp-mia", decision: "known-identity" },
      },
      "ssoLogin",
      mia,
      { subject: "idp-mia", decision: "known-identity" },
    ],
    [
      {
        action: "sso-link",
        outcome: "denied",
        user_id: mia,
        detail: { reason: "state-mismatch" },
      },
      "ssoLink",
      null,
      { reason: "state-mismatch" },
    ],
    [
      {
        action: "sso-link",
        outcome: "success",
        user_id: mia,
        detail: { decision: "link-to-caller" },
      },
      "ssoLink",
      mia,
      { decision: "link-to-caller" },
    ],
    [
      {
        action: "sso-unlink",
        outcome: "success",
        user_id: mia,
        detail: { identityId: ada },
      },
      "ssoUnlink",
      mia,
      { identityId: ada },
    ],
    [
      {
        action: "identity-provider-change",
        outcome: "success",
        user_id: ada,
        detail: { change: "create", slug: "corp" },
      },
      "identityProviderChange",
      ada,
      { change: "create", slug: "corp" },
    ],
    [
      {
        action: "client-auth",
        outcome: "failure",
        user_id: null,
        detail: { clientId: "f".repeat(32) },
      },
      "clientAuth",
      null,
      { clientId: "f".repeat(32) },
    ],
  ];
  await insertRows(cases.map(([stored]) => stored));

  await migrate(db, { migrationsFolder });

  expect(await storedRows()).toEqual(
    cases.map(([stored, action, actorId, detail]) => ({
      action,
      outcome: stored.outcome,
      user_id: stored.user_id,
      detail,
      has_actor_column: true,
      actor_id: actorId,
    })),
  );
});

test("the audit log migration fails on a stored action it does not know, and leaves every row as it was", async () => {
  const { db, ada, mia, insertRows, storedRows } =
    await previousAuditDatabase();
  await insertRows([
    {
      action: "user-update",
      outcome: "success",
      user_id: mia,
      detail: { by: ada, role: "admin" },
    },
    {
      action: "token-create",
      outcome: "success",
      user_id: ada,
      detail: {},
    },
  ]);
  const before = await storedRows();

  const failure = await migrate(db, { migrationsFolder }).then(
    () => null,
    (error: unknown) => error,
  );

  expect(failure).toMatchObject({
    cause: { code: "23514", constraint: "auth_audit_known_action" },
  });
  expect(await storedRows()).toEqual(before);
  expect(before).toEqual([
    {
      action: "user-update",
      outcome: "success",
      user_id: mia,
      detail: { by: ada, role: "admin" },
      has_actor_column: false,
      actor_id: null,
    },
    {
      action: "token-create",
      outcome: "success",
      user_id: ada,
      detail: {},
      has_actor_column: false,
      actor_id: null,
    },
  ]);
});

const tokenGrant = { grant_type: "client_credentials", scope: "read" };

test("the audit log migration replaces a stored client ID that is not shaped like one with the digest the writer stores for it, keeps a well-formed client ID, and the audit log never answers the stored plaintext", async () => {
  const previous = await previousAuditDatabase();
  const pasted = "rss_pasted-client-secret";
  const accented = "rss_sécret-秘密";
  const wellFormed = "f".repeat(32);
  await previous.insertRows([
    {
      action: "client-auth",
      outcome: "failure",
      user_id: null,
      detail: { clientId: pasted },
    },
    {
      action: "client-auth",
      outcome: "denied",
      user_id: null,
      detail: { clientId: pasted, reason: "too-many-attempts", limit: "ip" },
    },
    {
      action: "client-auth",
      outcome: "failure",
      user_id: null,
      detail: { clientId: accented },
    },
    {
      action: "client-auth",
      outcome: "failure",
      user_id: null,
      detail: { clientId: wellFormed },
    },
  ]);

  await migrate(previous.db, { migrationsFolder });

  const workspace = await setUpWorkspace(previous);
  const clientAuthEntries = async () => {
    const sent = await send(
      workspace.app,
      "GET",
      "/api/v1/audit-entries?type=clientAuth",
      { as: workspace.admin },
    );
    expect(sent.status).toBe(200);
    expect(JSON.stringify(sent.body)).not.toContain(pasted);
    expect(JSON.stringify(sent.body)).not.toContain(accented);
    const { data } = sent.body as {
      data: { metadata: Record<string, unknown> }[];
    };
    return data.map((entry) => entry.metadata).reverse();
  };
  const digestOf = (value: string) =>
    `sha256:${createHash("sha256").update(value).digest("hex")}`;
  const migrated = await clientAuthEntries();
  expect(migrated).toEqual([
    { clientId: digestOf(pasted), outcome: "failure" },
    {
      clientId: digestOf(pasted),
      reason: "too-many-attempts",
      limit: "ip",
      outcome: "denied",
    },
    { clientId: digestOf(accented), outcome: "failure" },
    { clientId: wellFormed, outcome: "failure" },
  ]);

  oauthRefused(
    await requestToken(
      workspace,
      { clientId: pasted, clientSecret: "rss_wrong" },
      tokenGrant,
    ),
    401,
    "invalid_client",
  );
  const written = (await clientAuthEntries()).at(-1);
  expect(written).toEqual(migrated[0]);
});

test(`after the audit log migration, ${failureLimits["account-ip"]} recent failures stored for a client ID that is not shaped like one still block the next attempt with it`, async () => {
  const previous = await previousAuditDatabase();
  const pasted = "rss_pasted-client-secret";
  await previous.insertRows(
    Array.from({ length: failureLimits["account-ip"] }, () => ({
      action: "client-auth",
      outcome: "failure",
      user_id: null,
      detail: { clientId: pasted },
    })),
  );

  await migrate(previous.db, { migrationsFolder });

  const workspace = await setUpWorkspace(previous);
  oauthRefused(
    await requestToken(
      workspace,
      { clientId: pasted, clientSecret: "rss_wrong" },
      tokenGrant,
    ),
    429,
    "invalid_client",
  );
});

test("the audit log migration succeeds on a by that is not a UUID, a by that names no actor, and a user that has no actor, records no actor for those rows, and keeps their detail", async () => {
  const { db, mia, insertRows, storedRows } = await previousAuditDatabase();
  const nobody = randomUUID();
  const unreadable: StoredAuditRow[] = [
    {
      action: "user-update",
      outcome: "success",
      user_id: mia,
      detail: { by: "not-a-uuid", role: "admin" },
    },
    {
      action: "user-update",
      outcome: "success",
      user_id: mia,
      detail: { by: nobody, role: "member" },
    },
    {
      action: "login",
      outcome: "success",
      user_id: nobody,
      detail: { email: "gone@example.test" },
    },
  ];
  await insertRows(unreadable);

  await migrate(db, { migrationsFolder });

  expect(await storedRows()).toEqual([
    {
      ...unreadable[0],
      action: "userUpdate",
      has_actor_column: true,
      actor_id: null,
    },
    {
      ...unreadable[1],
      action: "userUpdate",
      has_actor_column: true,
      actor_id: null,
    },
    { ...unreadable[2], has_actor_column: true, actor_id: null },
  ]);
});

test("the two-factor authentication migration adds empty tables, and a preexisting account still signs in with its password alone", async () => {
  const previous =
    await databaseOfThePreviousReleaseServedByThisOne("0023_audit_log");
  const workspace = await setUpOlderWorkspace(previous);

  await migrateToThisRelease(previous);

  const { rows } = await previous.pool.query(
    "SELECT (SELECT count(*)::int FROM user_totp) AS totp, (SELECT count(*)::int FROM user_totp_enrollment) AS enrollments, (SELECT count(*)::int FROM user_recovery_code) AS recovery_codes",
  );
  expect(rows).toEqual([{ totp: 0, enrollments: 0, recovery_codes: 0 }]);
  const signedIn = await send(workspace.app, "POST", "/api/v1/auth/login", {
    body: { email: "root@example.com", password: adminPassword },
  });
  expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
});

test("the OAuth sign-in migration keeps every personal token and agent access token, named or not, expiring or not, revoked or not, as it was, and the live ones still authenticate as their person or agent", async () => {
  const previous = await createDatabase("empty");
  const { pool } = previous;
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0029_sso_flow"),
  });
  const {
    rows: [ada],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada') RETURNING id",
  );
  await pool.query(
    "INSERT INTO app_user (actor_id, email, role) VALUES ($1, 'ada@example.test', 'member')",
    [ada?.id],
  );
  const {
    rows: [coder],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('agent', 'coder', 'Coder') RETURNING id",
  );
  await pool.query(
    "INSERT INTO agent (actor_id, owner_id, client_id, client_secret_hash) VALUES ($1, $2, $3, '\\x0a')",
    [coder?.id, ada?.id, "c".repeat(32)],
  );
  const secret = (prefix: string, character: string) =>
    `${prefix}${character.repeat(base62Length)}`;
  const tokens = [
    { actor: ada, kind: "human", name: "cli", secret: secret("rsp_", "a") },
    {
      actor: ada,
      kind: "human",
      name: "ci",
      secret: secret("rsp_", "b"),
      expires: true,
    },
    {
      actor: ada,
      kind: "human",
      name: "old",
      secret: secret("rsp_", "c"),
      revoked: true,
    },
    {
      actor: coder,
      kind: "agent",
      name: null,
      secret: secret("rso_", "d"),
      expires: true,
    },
    {
      actor: coder,
      kind: "agent",
      name: null,
      secret: secret("rso_", "e"),
      expires: true,
      revoked: true,
    },
  ];
  for (const token of tokens) {
    await pool.query(
      `INSERT INTO api_token (actor_id, kind, name, prefix, hash, scopes, expires_at, revoked_at)
       VALUES ($1, $2, $3, $4, $5, '{read}', CASE WHEN $6 THEN now() + interval '30 days' END, CASE WHEN $7 THEN now() END)`,
      [
        token.actor?.id,
        token.kind,
        token.name,
        token.secret.slice(0, 12),
        sha256(token.secret),
        token.expires === true,
        token.revoked === true,
      ],
    );
  }
  const storedTokens = async () =>
    (await pool.query("SELECT * FROM api_token ORDER BY id")).rows;
  const before = await storedTokens();

  await migrate(db, { migrationsFolder });

  expect(await storedTokens()).toEqual(
    before.map((row) => ({ ...row, grant_id: null })),
  );
  const { rows: checks } = await pool.query(
    "SELECT conname FROM pg_constraint WHERE conrelid = 'api_token'::regclass AND contype = 'c' ORDER BY conname",
  );
  expect(checks.map((row) => row.conname)).toEqual([
    "api_token_access_token_expires",
    "api_token_known_scopes",
    "api_token_named_only_when_personal",
  ]);
  const app = appFor(previous);
  const callers = [];
  for (const token of tokens) {
    const sent = await send(app, "GET", "/api/v1/me", {
      as: { kind: "token", secret: token.secret },
    });
    callers.push(
      sent.status === 200 ? (sent.body as { id: string }).id : sent.status,
    );
  }
  expect(callers).toEqual([ada?.id, ada?.id, 401, coder?.id, 401]);
});

test("the grant last use migration gives each existing grant the latest use of its access tokens, and no last use to a grant whose tokens were never used", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, { migrationsFolder: migrationsUpTo("0030_oauth_sign_in") });
  const {
    rows: [ada],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada') RETURNING id",
  );
  await pool.query(
    "INSERT INTO app_user (actor_id, email, role) VALUES ($1, 'ada@example.test', 'member')",
    [ada?.id],
  );
  await pool.query(
    "INSERT INTO oauth_client (id, name, redirect_uris, auth_method) VALUES ($1, 'Test client', '{http://127.0.0.1/callback}', 'none')",
    ["c".repeat(32)],
  );
  const grantOf = async () => {
    const {
      rows: [grant],
    } = await pool.query<{ id: string }>(
      "INSERT INTO oauth_grant (user_id, client_id, resource, scopes) VALUES ($1, $2, '/mcp', '{read}') RETURNING id",
      [ada?.id, "c".repeat(32)],
    );
    return grant?.id;
  };
  const used = await grantOf();
  const unused = await grantOf();
  const latest = new Date("2026-12-02T10:00:00Z");
  const tokens = [
    { grant: used, lastUsedAt: new Date("2026-12-01T10:00:00Z") },
    { grant: used, lastUsedAt: latest },
    { grant: used, lastUsedAt: null },
    { grant: unused, lastUsedAt: null },
  ];
  for (const [index, token] of tokens.entries()) {
    const secret = `rso_${String(index).repeat(base62Length)}`;
    await pool.query(
      `INSERT INTO api_token (actor_id, kind, prefix, hash, scopes, expires_at, grant_id, last_used_at)
       VALUES ($1, 'human', $2, $3, '{read}', now() + interval '1 day', $4, $5)`,
      [
        ada?.id,
        secret.slice(0, 12),
        sha256(secret),
        token.grant,
        token.lastUsedAt,
      ],
    );
  }

  await migrate(db, { migrationsFolder });

  const { rows } = await pool.query(
    "SELECT id, last_used_at FROM oauth_grant ORDER BY id",
  );
  expect(rows).toEqual([
    { id: used, last_used_at: latest },
    { id: unused, last_used_at: null },
  ]);
});

test("the OAuth client migration preserves dynamic and metadata document registrations", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0031_oauth_grant_last_used"),
  });
  await pool.query(`
    INSERT INTO oauth_client (id, name, redirect_uris, auth_method, metadata_expires_at)
    VALUES
      ('00000000000000000000000000000001', 'Dynamic', '{https://client.example.test/callback}', 'none', NULL),
      ('https://client.example.test/metadata', 'Document', '{https://client.example.test/callback}', 'none', now())
  `);
  await migrate(db, { migrationsFolder });
  const { rows } = await pool.query(
    "SELECT name, registration, created_by, disabled_at FROM oauth_client ORDER BY name",
  );
  expect(rows).toEqual([
    {
      name: "Document",
      registration: "document",
      created_by: null,
      disabled_at: null,
    },
    {
      name: "Dynamic",
      registration: "dynamic",
      created_by: null,
      disabled_at: null,
    },
  ]);
});

test("the approval migration backfills redirect URIs from unspent codes and preserves older grants", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0032_oauth_client_policy"),
  });
  const {
    rows: [person],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada') RETURNING id",
  );
  await pool.query(
    "INSERT INTO app_user (actor_id, email, role) VALUES ($1, 'ada@example.test', 'admin')",
    [person?.id],
  );
  const client = "https://client.example.test/client.json";
  const uri = "https://client.example.test/return";
  await pool.query(
    "INSERT INTO oauth_client (id, name, redirect_uris, auth_method, registration, metadata_expires_at) VALUES ($1, 'Document', ARRAY[$2]::text[], 'none', 'document', now())",
    [client, uri],
  );
  const {
    rows: [withCode, spent],
  } = await pool.query<{ id: string }>(
    "INSERT INTO oauth_grant (user_id, client_id, resource, scopes) VALUES ($1, $2, '/mcp', '{read}'), ($1, $2, '/mcp', '{read}') RETURNING id",
    [person?.id, client],
  );
  await pool.query(
    "INSERT INTO oauth_code (code_hash, grant_id, redirect_uri, code_challenge, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 minute')",
    [sha256("unspent"), withCode?.id, uri, "a".repeat(43)],
  );

  await migrate(db, { migrationsFolder });

  expect(
    (await pool.query("SELECT id, redirect_uri FROM oauth_grant ORDER BY id"))
      .rows,
  ).toEqual([
    { id: withCode?.id, redirect_uri: uri },
    { id: spent?.id, redirect_uri: null },
  ]);
  expect(
    (
      await pool.query("SELECT fetched_at FROM oauth_client WHERE id = $1", [
        client,
      ])
    ).rows,
  ).toEqual([{ fetched_at: null }]);
  expect(
    (await pool.query("SELECT id FROM oauth_client_approval")).rowCount,
  ).toBe(0);
});

test("the outcomes migration preserves every stored row and leaves every task without a project", async () => {
  const previous =
    await databaseOfThePreviousReleaseServedByThisOne("0023_audit_log");
  const workspace = await setUpOlderWorkspace(previous);
  const { pool, admin } = workspace;
  const team = await createProject(workspace, admin, "ENG");
  const member = await person(workspace, "sam");
  await setMember(workspace, team.key, member.id);
  const task = await newTask(workspace, admin, {
    title: "Keep the history",
    projectId: team.id,
  });
  written(
    await patchTask(workspace, admin, task.id, { assigneeId: member.id }),
  );
  await commentOn(workspace, member.credentials, task.id, "Ready");
  await newTask(workspace, member.credentials, {
    title: "Keep the number",
    projectId: team.id,
  });
  await dropTheColumnsOfLaterReleases(workspace);
  await pool.query(
    `INSERT INTO webhook_subscription (owner_id, owner_kind, url, filter, signing_secret, fanout_seq)
     VALUES ($1, 'human', 'https://hooks.example.test/', '{"types": ["task.*"], "projectIds": []}', '\\x00', 0)`,
    [member.id],
  );
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0033_oauth_client_approvals"),
  });
  const tables = await pool.query<{ name: string }>(
    "SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
  );
  const added: Record<string, string> = {
    app_user:
      "jsonb_build_object('email_trusted', true, 'owner', t.role = 'admin')",
    task: "jsonb_build_object('outcome_id', null, 'pull_request_stage', null, 'status_since', t.created_at, 'holder_since', (SELECT created_at FROM task_change WHERE task_id = t.id AND changes ? 'assigneeId'), 'awaits_holder', t.holder_id IS NOT NULL, 'manual_key', null, 'search_text', CASE WHEN normalize(t.title || ' ' || t.description, NFKC) = t.title || ' ' || t.description THEN lower((t.title || ' ' || t.description) collate pg_c_utf8) ELSE lower((t.title || ' ' || t.description) collate pg_c_utf8) || chr(10) || lower(normalize(t.title || ' ' || t.description, NFKC) collate pg_c_utf8) END)",
    web_session:
      "jsonb_build_object('opened_with', null, 'ends_at', t.created_at + interval '30 days')",
    project: `'{"visibility":"private","merged_default_only":false,"description":null,
      "deleted_at":null,"deletion_deadline":null,"removal_started_at":null,"removal_finished_at":null,
      "deletion_generation":0,"skip_delivery_through_seq":0}'::jsonb`,
    comment: `'{"resolved_by_id":null,"resolved_at":null}'::jsonb`,
    event: `'{"team_public":false}'::jsonb`,
    webhook_subscription:
      "jsonb_build_object('event_filter', t.filter, 'resource', 'legacy', 'team_id', null, 'custom_headers', '[]'::jsonb) #- '{filter}'",
  };
  async function snapshot(before: boolean) {
    const result = new Map<string, string[]>();
    for (const { name } of tables.rows) {
      const addition = before && added[name] ? ` || ${added[name]}` : "";
      const { rows } = await pool.query<{ value: string }>(
        `SELECT ((to_jsonb(t)${addition}) - 'restore_generation')::text AS value FROM ${name} t ORDER BY value`,
      );
      result.set(
        name,
        rows.map((row) => row.value),
      );
    }
    return result;
  }
  const expected = await snapshot(true);
  expect(expected.get("task")).toHaveLength(2);
  expect(expected.get("task_change")?.length).toBeGreaterThan(0);
  expect(expected.get("webhook_subscription")).toHaveLength(1);
  await migrate(db, { migrationsFolder });
  expect(await snapshot(false)).toEqual(expected);
  expect((await pool.query("SELECT * FROM outcome")).rows).toEqual([]);
  expect((await pool.query("SELECT * FROM outcome_team")).rows).toEqual([]);
});

test("maximum access defaults to full on existing clients and approvals and accepts read only for admin clients and approvals", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0035_activity_order"),
  });
  const {
    rows: [person],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada') RETURNING id",
  );
  await pool.query(
    "INSERT INTO app_user (actor_id, email, role) VALUES ($1, 'ada@example.test', 'admin')",
    [person?.id],
  );
  const redirect = "https://client.example.test/callback";
  await pool.query(
    `INSERT INTO oauth_client (id, name, redirect_uris, auth_method, registration, created_by, metadata_expires_at)
     VALUES ('admin', 'Registered', ARRAY[$1]::text[], 'none', 'admin', $2, null),
            ('dynamic', 'Dynamic', ARRAY[$1]::text[], 'none', 'dynamic', null, null),
            ('https://client.example.test/document', 'Document', ARRAY[$1]::text[], 'none', 'document', null, now())`,
    [redirect, person?.id],
  );
  await pool.query(
    `INSERT INTO oauth_client_approval (client_id, name, redirect_uris, approved_by, approved_at)
     VALUES ('https://client.example.test/document', 'Document', ARRAY[$1]::text[], $2, now())`,
    [redirect, person?.id],
  );

  await migrate(db, { migrationsFolder });
  expect(
    (
      await pool.query(
        "SELECT registration, maximum_access FROM oauth_client ORDER BY registration",
      )
    ).rows,
  ).toEqual([
    { registration: "admin", maximum_access: "full" },
    { registration: "document", maximum_access: "full" },
    { registration: "dynamic", maximum_access: "full" },
  ]);
  expect(
    (await pool.query("SELECT maximum_access FROM oauth_client_approval")).rows,
  ).toEqual([{ maximum_access: "full" }]);
  await pool.query(
    "UPDATE oauth_client SET maximum_access = 'read' WHERE registration = 'admin'",
  );
  await pool.query("UPDATE oauth_client_approval SET maximum_access = 'read'");
  for (const registration of ["dynamic", "document"]) {
    await expect(
      pool.query(
        "UPDATE oauth_client SET maximum_access = 'read' WHERE registration = $1",
        [registration],
      ),
    ).rejects.toMatchObject({
      constraint: "oauth_client_only_admin_maximum_access",
    });
  }
  await expect(
    pool.query(
      "UPDATE oauth_client SET maximum_access = 'write' WHERE registration = 'admin'",
    ),
  ).rejects.toMatchObject({
    constraint: "oauth_client_maximum_access",
  });
  await expect(
    pool.query("UPDATE oauth_client_approval SET maximum_access = 'write'"),
  ).rejects.toMatchObject({
    constraint: "oauth_client_approval_maximum_access",
  });
});

test("the grant subject migration keeps every grant of a person and its tokens as they were, makes the person its subject, and then refuses a token of any actor but the subject, a change of the agent under a token, and an agent that is a person", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0039_audit_retention_change"),
  });
  const actorOf = async (kind: string, handle: string) => {
    const { rows } = await pool.query<{ id: string }>(
      "INSERT INTO actor (kind, handle, display_name) VALUES ($1, $2, $2) RETURNING id",
      [kind, handle],
    );
    return one(rows).id;
  };
  const ada = await actorOf("human", "ada");
  await pool.query(
    "INSERT INTO app_user (actor_id, email, role) VALUES ($1, 'ada@example.test', 'admin')",
    [ada],
  );
  const coder = await actorOf("agent", "coder");
  await pool.query(
    "INSERT INTO agent (actor_id, owner_id, client_id, client_secret_hash) VALUES ($1, $2, $3, '\\x0a')",
    [coder, ada, "a".repeat(32)],
  );
  await pool.query(
    "INSERT INTO oauth_client (id, name, redirect_uris, auth_method, registration) VALUES ('client', 'Test client', '{http://127.0.0.1/callback}', 'none', 'dynamic')",
  );
  const grantOf = async (agent: string | null = null) => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO oauth_grant (user_id, client_id, resource, scopes${agent ? ", agent_id" : ""})
       VALUES ($1, 'client', '/mcp', '{read}'${agent ? ", $2" : ""}) RETURNING id`,
      agent ? [ada, agent] : [ada],
    );
    return one(rows).id;
  };
  let issued = 0;
  const tokenOf = (actor: string, kind: string, grant: string | null) => {
    const secret = `rso_${String(issued++).repeat(base62Length)}`;
    return pool.query(
      `INSERT INTO api_token (actor_id, kind, name, prefix, hash, scopes, expires_at, grant_id)
       VALUES ($1, $2, $3, $4, $5, '{read}', now() + interval '1 day', $6)`,
      [
        actor,
        kind,
        kind === "human" && grant === null ? "cli" : null,
        secret.slice(0, 12),
        sha256(secret),
        grant,
      ],
    );
  };
  const held = await grantOf();
  await tokenOf(ada, "human", held);
  await tokenOf(ada, "human", null);
  await tokenOf(coder, "agent", null);
  const stored = async (table: string) =>
    (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
  const grantsBefore = await stored("oauth_grant");
  const tokensBefore = await stored("api_token");

  await migrate(db, { migrationsFolder });

  expect(await stored("oauth_grant")).toEqual(
    grantsBefore.map((grant) => ({
      ...grant,
      agent_id: null,
      subject_id: ada,
    })),
  );
  expect(await stored("api_token")).toEqual(tokensBefore);
  const refusedBy = (constraint: string) => ({ constraint });
  const subjectOnly = refusedBy("api_token_grant_held_by_subject");
  await expect(tokenOf(coder, "agent", held)).rejects.toMatchObject(
    subjectOnly,
  );
  await expect(
    pool.query("UPDATE oauth_grant SET agent_id = $1 WHERE id = $2", [
      coder,
      held,
    ]),
  ).rejects.toMatchObject(subjectOnly);
  await expect(grantOf(ada)).rejects.toMatchObject(
    refusedBy("oauth_grant_agent_id_agent_actor_id_fk"),
  );
  const asCoder = await grantOf(coder);
  await expect(tokenOf(ada, "human", asCoder)).rejects.toMatchObject(
    subjectOnly,
  );
  await tokenOf(coder, "agent", asCoder);
  expect(
    (
      await pool.query("SELECT actor_id FROM api_token WHERE grant_id = $1", [
        asCoder,
      ])
    ).rows,
  ).toEqual([{ actor_id: coder }]);
});

test("the email trust migration keeps every existing account and trusts its email, and trusts the email of an account written without the column", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0040_oauth_grant_subject"),
  });
  const addPerson = async (handle: string, role: string) => {
    const { rows } = await pool.query<{ id: string }>(
      "INSERT INTO actor (kind, handle, display_name) VALUES ('human', $1, $1) RETURNING id",
      [handle],
    );
    await pool.query(
      "INSERT INTO app_user (actor_id, email, role) VALUES ($1, $2, $3)",
      [one(rows).id, `${handle}@example.test`, role],
    );
  };
  await addPerson("ada", "admin");
  await addPerson("mia", "member");
  const stored = async () =>
    (await pool.query("SELECT * FROM app_user ORDER BY email")).rows;
  const before = await stored();

  await migrate(db, {
    migrationsFolder: migrationsUpTo("0041_app_user_email_trusted"),
  });

  expect(await stored()).toEqual(
    before.map((account) => ({ ...account, email_trusted: true })),
  );
  await migrate(db, { migrationsFolder });
  await addPerson("nora", "member");
  expect((await stored()).at(-1)).toMatchObject({
    email: "nora@example.test",
    email_trusted: true,
  });
});

async function databaseWithAccountsBeforeTheOwnerColumn() {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0041_app_user_email_trusted"),
  });
  const addAccount = async (
    handle: string,
    role: string,
    suspended = false,
  ) => {
    const { rows } = await pool.query<{ id: string }>(
      "INSERT INTO actor (kind, handle, display_name, deactivated_at) VALUES ('human', $1, $1, CASE WHEN $2 THEN now() END) RETURNING id",
      [handle, suspended],
    );
    await pool.query(
      "INSERT INTO app_user (actor_id, email, email_trusted, role, password_hash, break_glass) VALUES ($1, $2, true, $3, 'hash', false)",
      [one(rows).id, `${handle}@example.test`, role],
    );
  };
  await addAccount("ada", "admin");
  await addAccount("cy", "admin", true);
  await addAccount("dee", "member");
  await addAccount("eli", "member", true);
  const owners = async () =>
    (
      await pool.query<{ handle: string; role: string; owner: boolean }>(
        "SELECT a.handle, u.role, u.owner FROM app_user u JOIN actor a ON a.id = u.actor_id ORDER BY a.handle",
      )
    ).rows;
  return { pool, db, addAccount, owners };
}

test("the workspace owner migration makes every existing admin an owner, suspended ones included, and no member, and then refuses a write of the column", async () => {
  const { pool, db, owners } = await databaseWithAccountsBeforeTheOwnerColumn();

  await migrate(db, {
    migrationsFolder: migrationsUpTo("0042_workspace_owner"),
  });

  expect(await owners()).toEqual([
    { handle: "ada", role: "admin", owner: true },
    { handle: "cy", role: "admin", owner: true },
    { handle: "dee", role: "member", owner: false },
    { handle: "eli", role: "member", owner: false },
  ]);
  const generatedAlways = { code: "428C9" };
  await expect(
    pool.query("UPDATE app_user SET owner = false"),
  ).rejects.toMatchObject(generatedAlways);
  await expect(
    pool.query(
      "INSERT INTO app_user (actor_id, email, role, owner) SELECT actor_id, 'new@example.test', 'member', true FROM app_user LIMIT 1",
    ),
  ).rejects.toMatchObject(generatedAlways);
});

test("after the workspace owner migration, the statements with which the previous release creates an account, changes a role and transfers break-glass succeed, and the owners are again the admins", async () => {
  const { pool, db, addAccount, owners } =
    await databaseWithAccountsBeforeTheOwnerColumn();
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0042_workspace_owner"),
  });

  await addAccount("fay", "admin");
  await addAccount("gus", "member");
  await pool.query(
    "UPDATE app_user SET role = 'member' WHERE email = 'ada@example.test'",
  );
  await pool.query(
    "UPDATE app_user SET role = 'admin' WHERE email = 'dee@example.test'",
  );
  await pool.query("UPDATE app_user SET break_glass = false WHERE break_glass");
  await pool.query(
    "UPDATE app_user SET break_glass = true, role = 'admin' WHERE email = 'gus@example.test'",
  );

  expect(await owners()).toEqual([
    { handle: "ada", role: "member", owner: false },
    { handle: "cy", role: "admin", owner: true },
    { handle: "dee", role: "admin", owner: true },
    { handle: "eli", role: "member", owner: false },
    { handle: "fay", role: "admin", owner: true },
    { handle: "gus", role: "admin", owner: true },
  ]);
});

test("the workspace roles migration keeps the owner flag of every account, and then an admin from before it is an owner, an admin invited after it is none, an account event stored before it is answered without workspaceRole, and nobody takes the flag from the only active owner", async () => {
  const previous =
    await databaseOfThePreviousReleaseServedByThisOne("0015_web_push");
  await acceptAuditRowsOfThisRelease(previous);
  const workspace = await setUpOlderWorkspace(previous);
  const { app, pool } = workspace;
  const ada = await addUser(workspace, "ada", "admin");
  const cy = await addUser(workspace, "cy", "admin");
  await addUser(workspace, "dee");
  await pool.query("UPDATE actor SET deactivated_at = now() WHERE id = $1", [
    cy.id,
  ]);
  await pool.query(
    "UPDATE event SET data = data #- '{object,workspaceRole}' WHERE type = 'actor.created'",
  );
  await restorePreviousAuditColumns(previous);
  await dropTheColumnsOfLaterReleases(previous);
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0052_github_reader"),
  });
  const flags = async () =>
    (
      await pool.query(
        "SELECT a.handle, u.role, u.owner FROM app_user u JOIN actor a ON a.id = u.actor_id ORDER BY a.handle",
      )
    ).rows;
  const before = await flags();
  expect(before).toEqual([
    { handle: "ada", role: "admin", owner: true },
    { handle: "cy", role: "admin", owner: true },
    { handle: "dee", role: "member", owner: false },
    { handle: "root", role: "admin", owner: true },
  ]);

  await migrate(db, { migrationsFolder });

  expect(await flags()).toEqual(before);
  const signedIn = await send(app, "POST", "/api/v1/auth/login", {
    body: { email: "ada@example.com", password: memberPassword },
  });
  const asAda = session(signedIn);
  expect(signedIn.body).toMatchObject({ workspaceRole: "owner" });
  const auditLog = (as: Credentials) =>
    send(app, "GET", "/api/v1/audit-entries", { as });
  expect((await auditLog(asAda)).status).toBe(200);
  const fay = await addUser(workspace, "fay", "admin", undefined, false);
  refused(await auditLog(fay.credentials), "workspace-owner-required");
  const created = await send(app, "GET", "/api/v1/events?types=actor.created", {
    as: asAda,
  });
  expect(
    EventsPage.parse(created.body).data.map(({ data }) =>
      "object" in data && "email" in data.object
        ? [data.object.handle, data.object.workspaceRole]
        : [],
    ),
  ).toEqual([
    ["root", undefined],
    ["ada", undefined],
    ["cy", undefined],
    ["dee", undefined],
    ["fay", "admin"],
  ]);
  await pool.query(
    "UPDATE actor SET deactivated_at = now() WHERE handle = 'root'",
  );
  const demotion = (as: Credentials) =>
    send(app, "PATCH", `/api/v1/users/${ada.id}`, {
      as,
      body: { workspaceRole: "admin" },
    });
  refused(await demotion(asAda), "forbidden");
  refused(await demotion(fay.credentials), "workspace-owner-required");
  await expect(
    runAdminCommand(previous.url, ["deactivate", "--email", "ada@example.com"]),
  ).rejects.toThrow(/last active owner/);
  expect(await flags()).toEqual(
    before.toSpliced(3, 0, { handle: "fay", role: "admin", owner: false }),
  );
});

test("the session origin migration keeps every existing session with no stored origin, stores a session written without the column the same way, and refuses an origin it does not know", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0042_workspace_owner"),
  });
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada') RETURNING id",
  );
  const userId = one(rows).id;
  await pool.query(
    "INSERT INTO app_user (actor_id, email, role) VALUES ($1, 'ada@example.test', 'admin')",
    [userId],
  );
  const startSession = (id: string) =>
    pool.query(
      "INSERT INTO web_session (id_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '30 days')",
      [sha256(id), userId],
    );
  await startSession("before the migration");
  const stored = async () =>
    (await pool.query("SELECT * FROM web_session ORDER BY created_at")).rows;
  const [before] = await stored();

  await migrate(db, { migrationsFolder });

  await startSession("by the previous release");
  expect(await stored()).toEqual([
    { ...before, opened_with: null, ends_at: before.expires_at },
    expect.objectContaining({ opened_with: null }),
  ]);
  await expect(
    pool.query("UPDATE web_session SET opened_with = 'token'"),
  ).rejects.toThrow(/web_session_opened_with/);
});

test("the known browser migration adds an empty table, and with a known browser stored, the statements with which the previous release starts a session, resets a password and deactivates an account succeed and leave the row", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0047_team_view_preferences"),
  });
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada') RETURNING id",
  );
  const userId = one(rows).id;
  await pool.query(
    "INSERT INTO app_user (actor_id, email, role, password_hash) VALUES ($1, 'ada@example.test', 'admin', 'hash')",
    [userId],
  );

  await migrate(db, { migrationsFolder });

  const stored = async () =>
    (await pool.query("SELECT * FROM known_browser")).rows;
  expect(await stored()).toEqual([]);
  await pool.query(
    "INSERT INTO known_browser (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '90 days')",
    [sha256("cookie"), userId],
  );
  const before = await stored();
  await pool.query(
    "INSERT INTO web_session (id_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '30 days')",
    [sha256("session"), userId],
  );
  await pool.query(
    "UPDATE app_user SET password_hash = 'new hash' WHERE actor_id = $1",
    [userId],
  );
  await pool.query("DELETE FROM web_session WHERE user_id = $1", [userId]);
  await pool.query("UPDATE actor SET deactivated_at = now() WHERE id = $1", [
    userId,
  ]);
  expect(await stored()).toEqual(before);
});

test("the session end migration ends each existing session 30 days after it was opened and no sooner than 7 days after the migration, keeps an expiry that comes sooner, and gives a session that the previous release starts or renews an end 30 days after it was opened", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0050_github_connection"),
  });
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada') RETURNING id",
  );
  const userId = one(rows).id;
  await pool.query(
    "INSERT INTO app_user (actor_id, email, role) VALUES ($1, 'ada@example.test', 'admin')",
    [userId],
  );
  const openSession = (name: string, daysAgo: number, expiresInDays: number) =>
    pool.query(
      "INSERT INTO web_session (id_hash, user_id, user_agent, created_at, expires_at) VALUES ($1, $2, $3, now() - make_interval(days => $4), now() + make_interval(days => $5))",
      [sha256(name), userId, name, daysAgo, expiresInDays],
    );
  await openSession("opened today", 0, 30);
  await openSession("opened 22 days ago", 22, 30);
  await openSession("opened 24 days ago", 24, 30);
  await openSession("opened 90 days ago", 90, 30);
  await openSession("expires in 2 days", 90, 2);
  const now = async () =>
    one((await pool.query<{ now: Date }>("SELECT now()")).rows).now.getTime();

  const before = await now();
  await migrate(db, { migrationsFolder });
  const after = await now();

  await openSession("opened by the previous release", 0, 30);
  await pool.query(
    "UPDATE web_session SET expires_at = now() + interval '30 days' WHERE user_agent = 'opened 22 days ago'",
  );
  const stored = await pool.query<{
    name: string;
    after_30_days: boolean;
    ends_at: Date;
    expires_sooner: boolean;
  }>(
    "SELECT user_agent AS name, ends_at = created_at + interval '30 days' AS after_30_days, ends_at, expires_at < ends_at AS expires_sooner FROM web_session",
  );
  const sevenDays = 7 * 24 * 60 * 60 * 1000;
  const sevenDaysAfterTheMigration = (endsAt: Date) =>
    before + sevenDays <= endsAt.getTime() &&
    endsAt.getTime() <= after + sevenDays;
  expect(
    Object.fromEntries(
      stored.rows.map((session) => [
        session.name,
        {
          end: session.after_30_days
            ? "30 days after it was opened"
            : sevenDaysAfterTheMigration(session.ends_at)
              ? "7 days after the migration"
              : session.ends_at,
          expiresSooner: session.expires_sooner,
        },
      ]),
    ),
  ).toEqual({
    "opened today": {
      end: "30 days after it was opened",
      expiresSooner: false,
    },
    "opened 22 days ago": {
      end: "30 days after it was opened",
      expiresSooner: false,
    },
    "opened 24 days ago": {
      end: "7 days after the migration",
      expiresSooner: false,
    },
    "opened 90 days ago": {
      end: "7 days after the migration",
      expiresSooner: false,
    },
    "expires in 2 days": {
      end: "7 days after the migration",
      expiresSooner: true,
    },
    "opened by the previous release": {
      end: "30 days after it was opened",
      expiresSooner: false,
    },
  });
});

async function databaseWithATeamBeforeItsVisibility() {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0043_web_session_opened_with"),
  });
  const { rows: actors } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('system', 'system', 'System') RETURNING id",
  );
  const { rows: accepted } = await pool.query<{ action: string }>(
    String.raw`SELECT (regexp_matches(pg_get_constraintdef(oid), '''(\w+)''::text', 'g'))[1] AS action FROM pg_constraint WHERE conname = 'auth_audit_known_action'`,
  );
  const earlierAuditActions = accepted.map((row) => row.action);
  expect(earlierAuditActions).toHaveLength(31);
  expect(earlierAuditActions).toContain("auditRetentionChange");
  const addTeamWithAnEvent = async (key: string, seq: number) => {
    const { rows } = await pool.query<{ id: string }>("SELECT uuidv7() AS id");
    const { id } = one(rows);
    await pool.query(
      "INSERT INTO project_key (key, project_id) VALUES ($1, $2)",
      [key, id],
    );
    await pool.query(
      "INSERT INTO project (id, key, name) VALUES ($2, $1, $1)",
      [key, id],
    );
    await pool.query(
      "INSERT INTO event (seq, type, actor_id, actor_kind, subject_type, subject_id, project_id, data) VALUES ($1, 'project.created', $2, 'system', 'project', $3, $3, '{}')",
      [seq, one(actors).id, id],
    );
  };
  const addAuditEntries = (actions: readonly string[]) =>
    pool.query(
      "INSERT INTO auth_audit (action, outcome) SELECT action, 'success' FROM unnest($1::text[]) AS action",
      [actions],
    );
  const stored = async () => ({
    teams: (
      await pool.query("SELECT key, visibility FROM project ORDER BY key")
    ).rows,
    events: (
      await pool.query(
        "SELECT seq::integer, team_public FROM event ORDER BY seq",
      )
    ).rows,
    auditActions: (
      await pool.query<{ action: string }>(
        "SELECT action FROM auth_audit ORDER BY id",
      )
    ).rows.map((row) => row.action),
  });
  return {
    pool,
    db,
    earlierAuditActions,
    addTeamWithAnEvent,
    addAuditEntries,
    stored,
  };
}

test("the team visibility migration makes every existing team private and no stored event public, keeps every stored audit action, and then accepts the two new audit actions and refuses an unknown action or visibility", async () => {
  const {
    pool,
    db,
    earlierAuditActions,
    addTeamWithAnEvent,
    addAuditEntries,
    stored,
  } = await databaseWithATeamBeforeItsVisibility();
  await addTeamWithAnEvent("ENG", 1);
  await addTeamWithAnEvent("OPS", 2);
  await addAuditEntries(earlierAuditActions);

  await migrate(db, { migrationsFolder });

  expect(await stored()).toEqual({
    teams: [
      { key: "ENG", visibility: "private" },
      { key: "OPS", visibility: "private" },
    ],
    events: [
      { seq: 1, team_public: false },
      { seq: 2, team_public: false },
    ],
    auditActions: earlierAuditActions,
  });
  await addAuditEntries(["teamCreationChange", "teamVisibilityChange"]);
  await expect(addAuditEntries(["teamRename"])).rejects.toMatchObject({
    code: "23514",
    constraint: "auth_audit_known_action",
  });
  await pool.query("UPDATE project SET visibility = 'public'");
  await expect(
    pool.query("UPDATE project SET visibility = 'secret'"),
  ).rejects.toMatchObject({ code: "23514", constraint: "project_visibility" });
});

test("after the team visibility migration, statements written for the schema before it still create a team, append an event and write each earlier audit action, and the team is private and the event is not public", async () => {
  const {
    db,
    earlierAuditActions,
    addTeamWithAnEvent,
    addAuditEntries,
    stored,
  } = await databaseWithATeamBeforeItsVisibility();
  await migrate(db, { migrationsFolder });

  await addTeamWithAnEvent("ENG", 1);
  await addAuditEntries(earlierAuditActions);

  expect(await stored()).toEqual({
    teams: [{ key: "ENG", visibility: "private" }],
    events: [{ seq: 1, team_public: false }],
    auditActions: earlierAuditActions,
  });
});

test("the webhook kinds migration keeps every stored webhook with its filter as an older webhook without a team, and then accepts a team and a workspace webhook and refuses a kind that does not fit its team, an unknown kind, an unknown team, and a new kind for an agent's webhook", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0044_team_visibility"),
  });
  const { rows: owners } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada'), ('agent', 'coder', 'Coder') RETURNING id",
  );
  const [person, agent] = owners.map((owner) => owner.id);
  const { rows: teams } = await pool.query<{ id: string }>(
    "SELECT uuidv7() AS id",
  );
  const teamId = one(teams).id;
  await pool.query(
    "INSERT INTO project_key (key, project_id) VALUES ('ENG', $1)",
    [teamId],
  );
  await pool.query(
    "INSERT INTO project (id, key, name) VALUES ($1, 'ENG', 'ENG')",
    [teamId],
  );
  await pool.query(
    `INSERT INTO webhook_subscription (owner_id, owner_kind, url, filter, signing_secret, fanout_seq)
     VALUES ($1, 'human', 'https://hooks.example.test/person', '{"types": ["task.*"], "projectIds": []}', '\\x00', 3),
            ($2, 'agent', 'https://hooks.example.test/agent', $3, '\\x01', 5)`,
    [person, agent, { types: [], projectIds: [teamId] }],
  );
  const stored = async (filter: string, kind: string) =>
    (
      await pool.query(
        `SELECT to_jsonb(t) - '{filter,event_filter,resource,team_id}'::text[] AS unchanged, ${filter} AS filter, ${kind} AS kind FROM webhook_subscription t ORDER BY url`,
      )
    ).rows;
  const before = await stored("filter", "'[\"legacy\", null]'::jsonb");
  expect(before.map((row) => row.filter)).toEqual([
    { types: [], projectIds: [teamId] },
    { types: ["task.*"], projectIds: [] },
  ]);

  await migrate(db, { migrationsFolder });

  expect(
    await stored("event_filter", "jsonb_build_array(resource, team_id)"),
  ).toEqual(before);
  const setKind = (ownerId: unknown, resource: string, team: string | null) =>
    pool.query(
      "UPDATE webhook_subscription SET resource = $2, team_id = $3 WHERE owner_id = $1",
      [ownerId, resource, team],
    );
  await setKind(person, "team", teamId);
  await setKind(person, "workspace", null);
  const refused = (constraint: string) => ({ code: "23514", constraint });
  for (const [resource, team] of [
    ["team", null],
    ["workspace", teamId],
    ["legacy", teamId],
  ] as const) {
    await expect(setKind(person, resource, team)).rejects.toMatchObject(
      refused("webhook_subscription_team_resource_has_team"),
    );
  }
  await expect(setKind(person, "agent", null)).rejects.toMatchObject(
    refused("webhook_subscription_resource"),
  );
  await expect(setKind(person, "team", randomUUID())).rejects.toMatchObject({
    code: "23503",
    constraint: "webhook_subscription_team_id_project_id_fk",
  });
  for (const [resource, team] of [
    ["team", teamId],
    ["workspace", null],
  ] as const) {
    await expect(setKind(agent, resource, team)).rejects.toMatchObject(
      refused("webhook_subscription_agent_is_legacy"),
    );
  }
});

test("the team views migration keeps every stored record as it was, takes a record of each new view, and still takes what the previous release writes", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0046_webhook_resource_kinds"),
  });
  const { rows: projects } = await pool.query<{ id: string }>(
    "INSERT INTO project_key (key, project_id) VALUES ('ENG', uuidv7()) RETURNING project_id AS id",
  );
  const projectId = one(projects).id;
  await pool.query(
    "INSERT INTO project (id, key, name, next_number) VALUES ($1, 'ENG', 'Eng', 1)",
    [projectId],
  );
  const save = (viewType: string, project: string | null, layout: string) =>
    pool.query(
      "INSERT INTO view_preferences (type, view_type, project_id, preferences) VALUES ('workspace', $1, $2, $3) ON CONFLICT (type, view_type, project_id, user_id) DO UPDATE SET preferences = excluded.preferences",
      [viewType, project, JSON.stringify({ layout })],
    );
  const stored = async () =>
    (await pool.query("SELECT * FROM view_preferences ORDER BY id")).rows;
  await save("allTasks", projectId, "board");
  await save("myTasks", null, "list");
  await expect(save("activeTasks", projectId, "board")).rejects.toThrow(
    /view_preferences_(project|view_type)/,
  );
  const before = await stored();

  await migrate(db, { migrationsFolder });

  expect(await stored()).toEqual(before);
  await save("activeTasks", projectId, "board");
  await save("backlog", projectId, "list");
  await save("allTasks", projectId, "list");
  await save("myTasksActivity", null, "list");
  await expect(save("allTasks", null, "list")).rejects.toThrow(
    /view_preferences_project/,
  );
  expect(
    (await stored()).map(({ view_type, preferences }) => [
      view_type,
      preferences.layout,
    ]),
  ).toEqual([
    ["allTasks", "list"],
    ["myTasks", "list"],
    ["activeTasks", "board"],
    ["backlog", "list"],
    ["myTasksActivity", "list"],
  ]);
});

test("the member webhook scope migration strips stored webhooks:manage from non-admins, revokes keys left without scopes without overwriting earlier revoked_at, and leaves current admins' keys intact", async () => {
  const testDb = await createDatabase("empty");
  const { pool } = testDb;
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0053_workspace_roles"),
  });
  await pool.query("INSERT INTO workspace (name) VALUES ('Acme')");
  const { rows: actors } = await pool.query<{ id: string; handle: string }>(
    `INSERT INTO actor (kind, handle, display_name) VALUES
     ('human', 'owner', 'Owner'),
     ('human', 'admin', 'Admin'),
     ('human', 'former', 'Former Admin'),
     ('agent', 'coder', 'Coder')
     RETURNING id, handle`,
  );
  const idOf = (handle: string) =>
    one(actors.filter((row) => row.handle === handle)).id;
  await pool.query(
    `INSERT INTO app_user (actor_id, email, role, owner) VALUES
     ($1, 'owner@example.test', 'admin', true),
     ($2, 'admin@example.test', 'admin', false),
     ($3, 'former@example.test', 'member', false)`,
    [idOf("owner"), idOf("admin"), idOf("former")],
  );
  await pool.query(
    "INSERT INTO agent (actor_id, owner_id, client_id, client_secret_hash) VALUES ($1, $2, $3, $4)",
    [idOf("coder"), idOf("owner"), "a".repeat(32), sha256("secret")],
  );
  const secretFor = (tag: string) => `rsp_${tag.padEnd(base62Length, "0")}`;
  const earlierRevoked = new Date("2026-01-01T00:00:00Z");
  const tokens = [
    {
      name: "owner-full",
      actorId: idOf("owner"),
      kind: "human",
      scopes: ["read", "webhooks:manage", "admin"],
      revokedAt: null,
      expiresAt: null,
    },
    {
      name: "owner-only",
      actorId: idOf("owner"),
      kind: "human",
      scopes: ["webhooks:manage"],
      revokedAt: null,
      expiresAt: null,
    },
    {
      name: "admin-key",
      actorId: idOf("admin"),
      kind: "human",
      scopes: ["read", "webhooks:manage"],
      revokedAt: null,
      expiresAt: null,
    },
    {
      name: "former-read-and-webhooks",
      actorId: idOf("former"),
      kind: "human",
      scopes: ["read", "webhooks:manage"],
      revokedAt: null,
      expiresAt: null,
    },
    {
      name: "former-webhooks-only",
      actorId: idOf("former"),
      kind: "human",
      scopes: ["webhooks:manage"],
      revokedAt: null,
      expiresAt: null,
    },
    {
      name: "former-already-revoked",
      actorId: idOf("former"),
      kind: "human",
      scopes: ["webhooks:manage"],
      revokedAt: earlierRevoked,
      expiresAt: null,
    },
    {
      name: "former-webhooks-and-admin",
      actorId: idOf("former"),
      kind: "human",
      scopes: ["webhooks:manage", "admin"],
      revokedAt: null,
      expiresAt: null,
    },
    {
      name: "former-ordinary",
      actorId: idOf("former"),
      kind: "human",
      scopes: ["read", "tasks:write"],
      revokedAt: null,
      expiresAt: null,
    },
  ] as const;
  for (const [index, token] of tokens.entries()) {
    const secret = secretFor(`k${index}`);
    await pool.query(
      `INSERT INTO api_token (actor_id, kind, name, prefix, hash, scopes, revoked_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        token.actorId,
        token.kind,
        token.name,
        secret.slice(0, 12),
        sha256(secret),
        token.scopes,
        token.revokedAt,
        token.expiresAt,
      ],
    );
  }
  await pool.query(
    `INSERT INTO api_token (actor_id, kind, name, prefix, hash, scopes, expires_at)
     VALUES ($1, 'agent', NULL, 'rso_agent000', $2, $3, now() + interval '30 days')`,
    [
      idOf("coder"),
      sha256(`rso_${"agent".padEnd(base62Length, "0")}`),
      ["read", "webhooks:manage"],
    ],
  );

  await migrate(db, { migrationsFolder });

  const { rows } = await pool.query<{
    name: string | null;
    kind: string;
    scopes: string[];
    revoked_at: Date | null;
  }>("SELECT name, kind, scopes, revoked_at FROM api_token ORDER BY id");
  const byName = new Map(rows.map((row) => [row.name ?? row.kind, row]));
  expect(byName.get("owner-full")).toMatchObject({
    scopes: ["read", "webhooks:manage", "admin"],
    revoked_at: null,
  });
  expect(byName.get("owner-only")).toMatchObject({
    scopes: ["webhooks:manage"],
    revoked_at: null,
  });
  expect(byName.get("admin-key")).toMatchObject({
    scopes: ["read", "webhooks:manage"],
    revoked_at: null,
  });
  expect(byName.get("former-read-and-webhooks")).toMatchObject({
    scopes: ["read"],
    revoked_at: null,
  });
  expect(byName.get("former-webhooks-only")?.scopes).toEqual([]);
  expect(byName.get("former-webhooks-only")?.revoked_at).toBeInstanceOf(Date);
  expect(byName.get("former-already-revoked")).toEqual({
    name: "former-already-revoked",
    kind: "human",
    scopes: [],
    revoked_at: earlierRevoked,
  });
  expect(byName.get("former-webhooks-and-admin")).toMatchObject({
    scopes: ["admin"],
    revoked_at: null,
  });
  expect(byName.get("former-ordinary")).toMatchObject({
    scopes: ["read", "tasks:write"],
    revoked_at: null,
  });
  expect(byName.get("agent")).toMatchObject({
    scopes: ["read"],
    revoked_at: null,
  });

  const app = appFor(testDb);
  const formerRead = { kind: "token", secret: secretFor("k3") } as const;
  const formerOnly = { kind: "token", secret: secretFor("k4") } as const;
  const formerAdmin = { kind: "token", secret: secretFor("k6") } as const;
  expect(
    (await send(app, "GET", "/api/v1/me", { as: formerRead })).body,
  ).toMatchObject({
    scopes: ["read"],
  });
  expect(
    (await send(app, "GET", "/api/v1/webhooks", { as: formerRead })).status,
  ).toBe(403);
  expect(
    (await send(app, "GET", "/api/v1/me", { as: formerOnly })).status,
  ).toBe(401);
  expect(
    (await send(app, "GET", "/api/v1/webhooks", { as: formerAdmin })).status,
  ).toBe(403);
});

test("the pull request notifications migration adds pullRequests on by default to stored settings, keeps existing settings and notifications, and accepts every new notification type", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0054_github_webhook"),
  });
  const {
    rows: [person],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada') RETURNING id",
  );
  await pool.query(
    "INSERT INTO app_user (actor_id, email, role) VALUES ($1, 'ada@example.test', 'admin')",
    [person?.id],
  );
  const existingCategories = {
    assignments: { desktop: false, mobile: true, email: false },
    mentions: { desktop: true, mobile: true, email: true },
    commentsAndReplies: { desktop: true, mobile: false, email: true },
    statusChanges: { desktop: false, mobile: false, email: false },
  };
  await pool.query(
    "INSERT INTO notification_settings (user_id, category_preferences, channel_preferences) VALUES ($1, $2, $3)",
    [
      person?.id,
      JSON.stringify(existingCategories),
      JSON.stringify({ desktop: true, mobile: true, email: true }),
    ],
  );
  const {
    rows: [project],
  } = await pool.query<{ id: string }>(
    "INSERT INTO project_key (key, project_id) VALUES ('ENG', uuidv7()) RETURNING project_id AS id",
  );
  await pool.query(
    "INSERT INTO project (id, key, name, next_number) VALUES ($1, 'ENG', 'Eng', 1)",
    [project?.id],
  );
  const {
    rows: [status],
  } = await pool.query<{ id: string }>(
    "INSERT INTO status (project_id, name, type, color, position) VALUES ($1, 'Todo', 'unstarted', '#82868e', 0) RETURNING id",
    [project?.id],
  );
  const {
    rows: [task],
  } = await pool.query<{ id: string }>(
    "INSERT INTO task_alias (project_id, number, task_id) VALUES ($1, 1, uuidv7()) RETURNING task_id AS id",
    [project?.id],
  );
  await pool.query(
    "INSERT INTO task (id, project_id, number, title, status_id, creator_id) VALUES ($1, $2, 1, 'One', $3, $4)",
    [task?.id, project?.id, status?.id, person?.id],
  );
  await pool.query(
    "INSERT INTO notification (user_id, event_seq, type, task_id, created_at) VALUES ($1, 1, 'taskAssignedToYou', $2, now())",
    [person?.id, task?.id],
  );

  await migrate(db, { migrationsFolder });

  const { rows: settings } = await pool.query<{
    category_preferences: unknown;
  }>("SELECT category_preferences FROM notification_settings");
  expect(settings).toEqual([
    {
      category_preferences: {
        ...existingCategories,
        pullRequests: { desktop: true, mobile: true, email: true },
      },
    },
  ]);
  for (const [index, type] of [
    "pullRequestMerged",
    "pullRequestClosed",
    "pullRequestChecksFailed",
    "pullRequestChangesRequested",
    "pullRequestApproved",
  ].entries()) {
    await pool.query(
      "INSERT INTO notification (user_id, event_seq, type, task_id, pull_request_url, created_at) VALUES ($1, $2, $3, $4, 'https://github.com/acme/web/pull/7', now())",
      [person?.id, index + 2, type, task?.id],
    );
  }
  await expect(
    pool.query(
      "INSERT INTO notification (user_id, event_seq, type, task_id, created_at) VALUES ($1, 99, 'unknownType', $2, now())",
      [person?.id, task?.id],
    ),
  ).rejects.toMatchObject({ code: "23514", constraint: "notification_type" });
});

test("migration 0059 populates search_text for existing tasks and keeps inserts without search_text working", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0058_pull_request_statuses"),
  });
  const {
    rows: [person],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada') RETURNING id",
  );
  const {
    rows: [project],
  } = await pool.query<{ id: string }>(
    "INSERT INTO project_key (key, project_id) VALUES ('ENG', uuidv7()) RETURNING project_id AS id",
  );
  await pool.query(
    "INSERT INTO project (id, key, name, next_number) VALUES ($1, 'ENG', 'Eng', 2)",
    [project?.id],
  );
  const {
    rows: [status],
  } = await pool.query<{ id: string }>(
    "INSERT INTO status (project_id, name, type, color, position) VALUES ($1, 'Todo', 'unstarted', '#82868e', 0) RETURNING id",
    [project?.id],
  );
  const {
    rows: [existing],
  } = await pool.query<{ id: string }>(
    "INSERT INTO task_alias (project_id, number, task_id) VALUES ($1, 1, uuidv7()) RETURNING task_id AS id",
    [project?.id],
  );
  await pool.query(
    "INSERT INTO task (id, project_id, number, title, description, status_id, creator_id) VALUES ($1, $2, 1, 'ｶｰﾄ確認', 'ＡＢＣ１２３', $3, $4)",
    [existing?.id, project?.id, status?.id, person?.id],
  );

  await migrate(db, { migrationsFolder });

  const {
    rows: [added],
  } = await pool.query<{ id: string }>(
    "INSERT INTO task_alias (project_id, number, task_id) VALUES ($1, 2, uuidv7()) RETURNING task_id AS id",
    [project?.id],
  );
  await pool.query(
    "INSERT INTO task (id, project_id, number, title, description, status_id, creator_id) VALUES ($1, $2, 2, 'ｶﾞｲﾄﾞ', '', $3, $4)",
    [added?.id, project?.id, status?.id, person?.id],
  );
  const {
    rows: [plain],
  } = await pool.query<{ id: string }>(
    "INSERT INTO task_alias (project_id, number, task_id) VALUES ($1, 3, uuidv7()) RETURNING task_id AS id",
    [project?.id],
  );
  await pool.query(
    "INSERT INTO task (id, project_id, number, title, description, status_id, creator_id) VALUES ($1, $2, 3, 'Plain task', '', $3, $4)",
    [plain?.id, project?.id, status?.id, person?.id],
  );
  const { rows } = await pool.query<{ number: number; search_text: string }>(
    "SELECT number, search_text FROM task ORDER BY number",
  );
  expect(rows).toEqual([
    { number: 1, search_text: "ｶｰﾄ確認 ａｂｃ１２３\nカート確認 abc123" },
    { number: 2, search_text: "ｶﾞｲﾄﾞ \nガイド " },
    { number: 3, search_text: "plain task " },
  ]);
});

test("migration 0061 fills since when each existing task has its status and its holder, takes the creation of a task without history, and changes nothing else", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, { migrationsFolder: migrationsUpTo("0060_saved_view") });
  const { rows: people } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada'), ('human', 'bo', 'Bo') RETURNING id",
  );
  const [ada = "", bo = ""] = people.map(({ id }) => id);
  const {
    rows: [team],
  } = await pool.query<{ id: string }>(
    "INSERT INTO project_key (key, project_id) VALUES ('ENG', uuidv7()) RETURNING project_id AS id",
  );
  await pool.query(
    "INSERT INTO project (id, key, name, next_number) VALUES ($1, 'ENG', 'Eng', 3)",
    [team?.id],
  );
  const {
    rows: [status],
  } = await pool.query<{ id: string }>(
    "INSERT INTO status (project_id, name, type, color, position) VALUES ($1, 'Todo', 'unstarted', '#82868e', 0) RETURNING id",
    [team?.id],
  );
  const { rows: places } = await pool.query<{ id: string }>(
    "INSERT INTO task_alias (project_id, number, task_id) VALUES ($1, 1, uuidv7()), ($1, 2, uuidv7()) RETURNING task_id AS id",
    [team?.id],
  );
  const created = "2026-12-01T00:00:00.000Z";
  for (const [index, { id }] of places.entries())
    await pool.query(
      "INSERT INTO task (id, project_id, number, title, status_id, creator_id, assignee_id, version, created_at, updated_at) VALUES ($1, $2, $3, 'Work', $4, $5, $6, 7, $7, $7)",
      [id, team?.id, index + 1, status?.id, bo, ada, created],
    );
  const entry = (at: string, changes: object) =>
    pool.query(
      "INSERT INTO task_change (task_id, actor_id, changes, created_at) VALUES ($1, $2, $3, $4)",
      [places[0]?.id, bo, JSON.stringify(changes), at],
    );
  const statusId = { from: null, to: status?.id };
  await entry(created, { statusId, assigneeId: { from: null, to: bo } });
  const handedOver = "2026-12-03T00:00:00.000Z";
  await entry(handedOver, { assigneeId: { from: bo, to: ada } });
  const stored = async () =>
    (await pool.query("SELECT * FROM task ORDER BY number")).rows;
  const before = await stored();

  await migrate(db, { migrationsFolder: migrationsUpTo("0061_task_since") });

  const at = (iso: string) => new Date(iso);
  expect(await stored()).toEqual([
    {
      ...before[0],
      status_since: at(created),
      holder_since: at(handedOver),
      awaits_holder: true,
    },
    {
      ...before[1],
      status_since: at(created),
      holder_since: at(created),
      awaits_holder: false,
    },
  ]);

  await pool.query(
    "UPDATE task SET status_since = '2026-12-03T00:00:00.123999Z' WHERE number = 2",
  );
  await migrate(db, { migrationsFolder });
  const { rows } = await pool.query(
    "SELECT to_char(status_since AT TIME ZONE 'UTC', 'SS.US') AS since FROM task ORDER BY number",
  );
  expect(rows).toEqual([{ since: "00.000000" }, { since: "00.123000" }]);
});

test("migration 0063 adds the favorites, whose rows go with their person and their target, and rewrites no existing table or index", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0062_task_status_milliseconds"),
  });
  const added = async (text: string, values: unknown[] = []) =>
    (await pool.query<{ id: string }>(text, values)).rows[0]?.id;
  const ada = await added(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada') RETURNING id",
  );
  await pool.query(
    "INSERT INTO app_user (actor_id, email, role) VALUES ($1, 'ada@example.test', 'member')",
    [ada],
  );
  const team = await added(
    "INSERT INTO project_key (key, project_id) VALUES ('ENG', uuidv7()) RETURNING project_id AS id",
  );
  await pool.query(
    "INSERT INTO project (id, key, name) VALUES ($1, 'ENG', 'Eng')",
    [team],
  );
  const view = await added(
    "INSERT INTO saved_view (project_id, owner_id, name, shared, view_type, filter, display, time_zone, updated_by) VALUES ($1, $2, 'Bugs', false, 'allTasks', '[]', '{}', 'UTC', $2) RETURNING id",
    [team, ada],
  );
  const files = async () =>
    (
      await pool.query(
        "SELECT relname, relfilenode FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname NOT LIKE 'favorite%' ORDER BY relname",
      )
    ).rows;
  const before = await files();

  await migrate(db, { migrationsFolder: migrationsUpTo("0063_favorite") });

  expect(await files()).toEqual(before);
  const add = (columns: string, ...values: unknown[]) =>
    pool.query(
      `INSERT INTO favorite (position, ${columns}) VALUES (1, ${values.map((_, at) => `$${at + 1}`)})`,
      values,
    );
  await add("user_id, team_id", ada, team);
  await add("user_id, view_id", ada, view);
  await expect(add("user_id, view_id", ada, view)).rejects.toThrow(
    "favorite_once",
  );
  await expect(add("user_id", ada)).rejects.toThrow("favorite_one_target");
  await expect(
    add("user_id, team_id, view_id", ada, team, view),
  ).rejects.toThrow("favorite_one_target");
  const left = async () => (await pool.query("SELECT FROM favorite")).rowCount;
  await pool.query("DELETE FROM saved_view");
  expect(await left()).toBe(1);
  await pool.query("DELETE FROM app_user");
  expect(await left()).toBe(0);
});

test("migration 0065 adds nullable resolution columns without an index, preserves existing comments and stored events, and enforces root comment resolution", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0064_task_template"),
  });
  const {
    rows: [ada],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada') RETURNING id",
  );
  await pool.query(
    "INSERT INTO app_user (actor_id, email, role, owner) VALUES ($1, 'ada@example.test', 'admin', true)",
    [ada?.id],
  );
  const {
    rows: [team],
  } = await pool.query<{ id: string }>(
    "INSERT INTO project_key (key, project_id) VALUES ('ENG', uuidv7()) RETURNING project_id AS id",
  );
  await pool.query(
    "INSERT INTO project (id, key, name, next_number) VALUES ($1, 'ENG', 'Eng', 2)",
    [team?.id],
  );
  await pool.query(
    "INSERT INTO project_member (project_id, actor_id, role) VALUES ($1, $2, 'admin')",
    [team?.id, ada?.id],
  );
  const {
    rows: [status],
  } = await pool.query<{ id: string }>(
    "INSERT INTO status (project_id, name, type, color, position) VALUES ($1, 'Todo', 'unstarted', '#82868e', 0) RETURNING id",
    [team?.id],
  );
  const {
    rows: [place],
  } = await pool.query<{ id: string }>(
    "INSERT INTO task_alias (project_id, number, task_id) VALUES ($1, 1, uuidv7()) RETURNING task_id AS id",
    [team?.id],
  );
  await pool.query(
    "INSERT INTO task (id, project_id, number, title, status_id, creator_id) VALUES ($1, $2, 1, 'Discuss', $3, $4)",
    [place?.id, team?.id, status?.id, ada?.id],
  );
  const createdAt = "2026-12-01T10:00:00.000Z";
  const {
    rows: [root],
  } = await pool.query<{ id: string }>(
    "INSERT INTO comment (task_id, author_id, author_kind, type, body, created_at) VALUES ($1, $2, 'human', 'comment', 'Ship today?', $3) RETURNING id",
    [place?.id, ada?.id, createdAt],
  );
  await pool.query("INSERT INTO event_log_head (last_seq) VALUES (1)");
  await pool.query(
    `INSERT INTO event (seq, type, actor_id, actor_kind, subject_type, subject_id, task_id, project_id, data)
     VALUES (1, 'comment.created', $1, 'human', 'comment', $2, $3, $4, $5)`,
    [
      ada?.id,
      root?.id,
      place?.id,
      team?.id,
      JSON.stringify({
        object: {
          id: root?.id,
          taskId: place?.id,
          authorId: ada?.id,
          parentId: null,
          body: "Ship today?",
          createdAt,
          editedAt: null,
          deletedAt: null,
          type: "comment",
          changeId: null,
        },
        mentions: [],
      }),
    ],
  );
  const indexesBefore = await pool.query(
    "SELECT indexname FROM pg_indexes WHERE tablename = 'comment' ORDER BY indexname",
  );

  await migrate(db, {
    migrationsFolder: migrationsUpTo("0065_resolve_thread"),
  });

  const indexesAfter = await pool.query(
    "SELECT indexname FROM pg_indexes WHERE tablename = 'comment' ORDER BY indexname",
  );
  expect(indexesAfter.rows).toEqual(indexesBefore.rows);
  await migrate(db, { migrationsFolder });
  const app = appFor({ pool });
  const secret = `rsp_${"resolve65".padEnd(base62Length, "0")}`;
  await pool.query(
    `INSERT INTO api_token (actor_id, kind, name, prefix, hash, scopes)
     VALUES ($1, 'human', 'cli', 'rsp_resolve6', $2, $3)`,
    [ada?.id, sha256(secret), ["read", "comments:write", "admin"]],
  );
  const token = { kind: "token", secret } as const;
  const events = await send(app, "GET", "/api/v1/events", { as: token });
  expect(events.status, events.text).toBe(200);
  expect(EventsPage.parse(events.body).data[0]).toMatchObject({
    type: "comment.created",
    data: { object: { id: root?.id, resolvedById: null, resolvedAt: null } },
  });
  const resolved = await send(
    app,
    "POST",
    `/api/v1/comments/${root?.id}/resolve`,
    { as: token },
  );
  expect(resolved.status, resolved.text).toBe(200);
  expect(resolved.body).toMatchObject({ id: root?.id, resolvedById: ada?.id });
  await expect(
    pool.query("UPDATE comment SET resolved_at = NULL WHERE id = $1", [
      root?.id,
    ]),
  ).rejects.toThrow(/comment_resolved_root_only/);
  await expect(
    pool.query(
      "INSERT INTO comment (task_id, author_id, author_kind, type, parent_id, body, resolved_by_id, resolved_at) VALUES ($1, $2, 'human', 'comment', $3, 'Reply', $2, now())",
      [place?.id, ada?.id, root?.id],
    ),
  ).rejects.toThrow(/comment_resolved_root_only/);
});

test("migration 0066 keeps linked tasks, leaves past targets unknown and allows older writes", {
  timeout: 60_000,
}, async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0058_pull_request_statuses"),
  });
  await pool.query(`
    INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'author', 'Author');
    INSERT INTO project_key (key, project_id) VALUES ('ENG', uuidv7());
    INSERT INTO project (id, key, name, next_number) SELECT project_id, key, 'Engineering', 20001 FROM project_key;
    INSERT INTO status (project_id, name, type, color, position) SELECT id, 'Todo', 'unstarted', '#82868e', 0 FROM project;
    INSERT INTO task_alias (project_id, number, task_id) SELECT id, n, uuidv7() FROM project, generate_series(1, 20000) n;
    INSERT INTO task (id, project_id, number, title, status_id, creator_id, pull_request_stage)
      SELECT task_id, a.project_id, number, 'Work', s.id, u.id, 'merged' FROM task_alias a JOIN status s USING (project_id), actor u WHERE u.handle = 'author';
    INSERT INTO pull_request (owner, name, number, state) SELECT 'org', 'web', number, 'merged' FROM task;
    INSERT INTO task_pull_request (task_id, pull_request_id, created_by, created_at)
      SELECT t.id, p.id, creator_id, now() FROM task t JOIN pull_request p USING (number);
    CREATE TABLE original_links AS SELECT * FROM task_pull_request;
  `);
  await migrate(db, { migrationsFolder });
  const { rows } = await pool.query(`
    SELECT merged_default_only, merged_into_default, pull_request_stage, count(*)::int AS links
    FROM task_pull_request l JOIN original_links o USING (task_id, pull_request_id, created_by, created_at)
    JOIN task t ON t.id = l.task_id JOIN project team ON team.id = t.project_id
    JOIN pull_request p ON p.id = l.pull_request_id
    WHERE t.number = p.number AND p.state = 'merged' GROUP BY 1, 2, 3
  `);
  expect(rows).toEqual([
    {
      merged_default_only: false,
      merged_into_default: null,
      pull_request_stage: "merged",
      links: 20000,
    },
  ]);
  const added = await pool.query(
    "INSERT INTO pull_request (owner, name, number) VALUES ('org','web',20001) RETURNING merged_into_default",
  );
  expect(added.rows).toEqual([{ merged_into_default: null }]);
});

test("personal view displays start empty and team lists still accept older writes", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0058_pull_request_statuses"),
  });
  const teamId = randomUUID();
  await pool.query(
    "INSERT INTO project_key (key, project_id) VALUES ('ENG', $1)",
    [teamId],
  );
  await pool.query(
    "INSERT INTO project (id, key, name) VALUES ($1, 'ENG', 'Eng')",
    [teamId],
  );
  const save = (layout: string) =>
    pool.query(
      "INSERT INTO view_preferences (type, view_type, project_id, preferences) VALUES ('workspace', 'allTasks', $1, $2) ON CONFLICT (type, view_type, project_id, user_id) DO UPDATE SET preferences = excluded.preferences RETURNING preferences",
      [teamId, JSON.stringify({ layout })],
    );
  const before = await save("list");
  await migrate(db, { migrationsFolder });
  expect(
    (await pool.query("SELECT preferences FROM view_preferences")).rows,
  ).toEqual(before.rows);
  expect((await pool.query("SELECT * FROM view_display")).rows).toEqual([]);
  expect((await save("board")).rows).toEqual([
    { preferences: { layout: "board" } },
  ]);
});

test("initiative withdrawal keeps existing initiatives and older inserts active", async () => {
  const blank = await createDatabase("empty");
  const { pool } = blank;
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0082_initiative_storage"),
  });
  const w = await setUpOlderWorkspace(blank);
  const owner = await adminId(w);
  const team = await createProject(w, w.admin, "ENG");
  const home = result(
    await outcomes(w, w.admin).create({ name: "Plan", leadTeamId: team.id }),
    201,
  );
  const insert = () =>
    pool.query(
      `with plan as (
         insert into initiative(name, goal, owner_id, owner_kind, target_on, home_outcome_id, version)
         values ('Pilot', 'Open registration', $1, 'human', current_date, $2, 7)
         returning id, home_outcome_id
       ) insert into initiative_outcome(initiative_id, outcome_id)
         select id, home_outcome_id from plan`,
      [owner, home.id],
    );
  const storage = async () =>
    (await pool.query("select pg_relation_filenode('initiative') as node"))
      .rows;
  await insert();
  const before = (await pool.query("select * from initiative")).rows;
  const files = await storage();
  await migrate(db, { migrationsFolder });
  expect(await storage()).toEqual(files);
  expect((await pool.query("select * from initiative")).rows).toEqual([
    { ...before[0], withdrawn: false },
  ]);
  await insert();
  const plans = await pool.query("select withdrawn, version from initiative");
  expect(plans.rows).toEqual([
    { withdrawn: false, version: 7 },
    { withdrawn: false, version: 7 },
  ]);
});

test.each([
  ["0083_initiative_withdrawal", "0082_initiative_storage"],
  ["0086_restore_generation", "0085_outcome_decision"],
])("migration %s restores the lock timeout", async (name, before) => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, { migrationsFolder: migrationsUpTo(before) });
  const migration = readFileSync(join(migrationsFolder, `${name}.sql`), "utf8");
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '4s'`);
    await tx.execute(sql.raw(migration));
    expect((await tx.execute(sql`SHOW lock_timeout`)).rows).toEqual([
      { lock_timeout: "4s" },
    ]);
  });
});

test("the restore generation migration gives an existing workspace an ID", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0084_required_task_placement"),
  });
  await pool.query("insert into workspace (name) values ('Acme')");
  await migrate(db, { migrationsFolder });
  const { rows } = await pool.query("select restore_generation from workspace");
  expect(rows).toEqual([
    { restore_generation: expect.stringMatching(/^[0-9a-f-]{36}$/) },
  ]);
});

test("workspace views keep team rows and indexes in place and accept team writes", async () => {
  const blank = await createDatabase("empty");
  const { pool } = blank;
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0080_task_status_priority"),
  });
  const w = await setUpOlderWorkspace(blank);
  const team = await createProject(w, w.admin, "ENG");
  const create = () =>
    send(w.app, "POST", "/api/v1/views", {
      as: w.admin,
      body: { teamId: team.id, name: "Backlog", viewType: "backlog" },
    });
  expect((await create()).status).toBe(201);
  const snapshot = async () => [
    (await pool.query("SELECT * FROM saved_view")).rows,
    (
      await pool.query(
        "SELECT relname,relfilenode FROM pg_class WHERE relname LIKE 'saved_view%' ORDER BY relname",
      )
    ).rows,
  ];
  const before = await snapshot();
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '4s'`);
    await tx.execute(
      sql.raw(
        readFileSync(
          join(migrationsFolder, "0081_workspace_views.sql"),
          "utf8",
        ),
      ),
    );
    expect((await tx.execute(sql`SHOW lock_timeout`)).rows).toEqual([
      { lock_timeout: "4s" },
    ]);
  });
  expect(await snapshot()).toEqual(before);
  expect((await create()).status).toBe(201);
  await expect(
    pool.query("UPDATE saved_view SET project_id=NULL"),
  ).rejects.toThrow("saved_view_workspace_type");
  expect(
    (
      await send(w.app, "POST", "/api/v1/workspace-views", {
        as: w.admin,
        body: { name: "All" },
      })
    ).status,
  ).toBe(201);
});

test("workspace view migration lets reads through between lock attempts", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0080_task_status_priority"),
  });
  const migration = readFileSync(
    join(migrationsFolder, "0081_workspace_views.sql"),
    "utf8",
  );
  const blocker = await pool.connect();
  const changing = await pool.connect();
  let applying: Promise<unknown> | undefined;
  let held = false;
  let changingTransaction = false;
  try {
    await blocker.query("BEGIN");
    held = true;
    await blocker.query("SELECT * FROM saved_view");
    await changing.query("BEGIN");
    changingTransaction = true;
    await changing.query("SET LOCAL lock_timeout = '4s'");
    const { rows } = await changing.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid",
    );
    const pid = one(rows).pid;
    applying = changing.query(migration);
    await expect
      .poll(
        async () => {
          const { rows } = await pool.query<{ wait_event: string | null }>(
            "SELECT wait_event FROM pg_stat_activity WHERE pid=$1",
            [pid],
          );
          return rows[0]?.wait_event;
        },
        { timeout: 900 },
      )
      .toBe("PgSleep");
    const read = pool.query("SELECT count(*)::int AS count FROM saved_view");
    let readCompleted = false;
    void read.then(
      () => {
        readCompleted = true;
      },
      () => {
        readCompleted = true;
      },
    );
    await expect.poll(() => readCompleted, { timeout: 750 }).toBe(true);
    expect((await read).rows).toEqual([{ count: 0 }]);
    await blocker.query("COMMIT");
    held = false;
    await applying;
    expect((await changing.query("SHOW lock_timeout")).rows).toEqual([
      { lock_timeout: "4s" },
    ]);
    await changing.query("COMMIT");
    changingTransaction = false;
  } finally {
    if (held) await blocker.query("ROLLBACK").catch(() => {});
    if (applying) await applying.catch(() => {});
    if (changingTransaction) await changing.query("ROLLBACK").catch(() => {});
    blocker.release();
    changing.release();
  }
});

test("existing task memberships keep their decisions and have unknown placement after migration", async () => {
  const blank = await createDatabase("empty");
  const { pool } = blank;
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0083_initiative_withdrawal"),
  });
  const w = await setUpOlderWorkspace(blank);
  const owner = await adminId(w);
  const team = await createProject(w, w.admin, "ENG");
  const home = result(
    await outcomes(w, w.admin).create({ name: "Plan", leadTeamId: team.id }),
    201,
  );
  const input = { teamId: team.id, outcomeId: home.id, title: "Prepare" };
  const task = await newTask(w, w.admin, input);
  const plan = randomUUID();
  await pool.query(
    `with added as (
       insert into initiative(id, name, goal, owner_id, owner_kind, target_on, home_outcome_id)
       values ($1, 'Pilot', 'Open registration', $2, 'human', current_date, $3) returning id, home_outcome_id
     ) insert into initiative_outcome(initiative_id, outcome_id)
       select id, home_outcome_id from added`,
    [plan, owner, home.id],
  );
  await pool.query(
    `with stage as (
       insert into milestone(outcome_id, name, target_on) values ($1, 'Open', current_date) returning id
     ), members as (
       insert into required_task(initiative_id, milestone_id, outcome_id, task_id, origin)
       select $2::uuid, null::uuid, null::uuid, $3::uuid, 'initial'
       union all select null, id, $1, $3, 'added' from stage returning id, origin
     ) insert into scope_decision(required_task_id, version, action, actor_id)
       select id, 1, case when origin='initial' then 'initial' else 'add' end, $4 from members`,
    [home.id, plan, task.id, owner],
  );
  await pool.query(
    `with excluded as (
       update required_task set included=false, version=2 where initiative_id=$1 returning id, version
     ) insert into scope_decision(required_task_id, version, action, actor_id)
       select id, version, 'exclude', $2 from excluded`,
    [plan, owner],
  );
  const rows = async (query: string) => (await pool.query(query)).rows;
  const snapshot = async () => ({
    file: await rows("select pg_relation_filenode('required_task')"),
    decisions: await rows(
      "select * from scope_decision order by required_task_id, version",
    ),
    members: await rows("select * from required_task order by included, id"),
  });
  const before = await snapshot();
  expect(before.members.map((row) => row.included)).toEqual([false, true]);
  expect(before.decisions).toHaveLength(3);
  await migrate(db, { migrationsFolder });
  const after = await snapshot();
  expect(after.file).toEqual(before.file);
  expect(after.decisions).toStrictEqual(before.decisions);
  const unknown = { last_team_id: null, last_outcome_id: null };
  expect(after.members).toStrictEqual(
    before.members.map((row) => ({ ...row, ...unknown })),
  );
  const other = await newTask(w, w.admin, input);
  const inserted = await pool.query(
    "insert into required_task(initiative_id, task_id, origin) values ($1, $2, 'added') returning *",
    [plan, other.id],
  );
  expect(inserted.rows).toMatchObject([unknown]);
  const save = (teamId: string | null, outcomeId: string | null) =>
    pool.query(
      "update required_task set last_team_id=$1, last_outcome_id=$2 where task_id=$3",
      [teamId, outcomeId, other.id],
    );
  const failure = { code: "23514", constraint: "required_task_placement" };
  await expect(save(other.projectId, null)).rejects.toMatchObject(failure);
  await expect(save(null, other.outcomeId)).rejects.toMatchObject(failure);
  await save(other.projectId, other.outcomeId);
  expect((await snapshot()).members).toContainEqual({
    ...inserted.rows[0],
    last_team_id: team.id,
    last_outcome_id: home.id,
  });
});

test("the task placement migration bounds lock waits and restores the lock timeout", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0083_initiative_withdrawal"),
  });
  const migration = readFileSync(
    join(migrationsFolder, "0084_required_task_placement.sql"),
    "utf8",
  );
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '4s'`);
    await tx.execute(sql`LOCK TABLE required_task IN ACCESS SHARE MODE`);
    const blocked = pool.query(migration);
    await expect(blocked).rejects.toMatchObject({ code: "55P03" });
    await tx.execute(sql.raw(migration));
    expect((await tx.execute(sql`SHOW lock_timeout`)).rows).toEqual([
      { lock_timeout: "4s" },
    ]);
  });
});

test.each(["actor", "outcome"])(
  "the Project decision migration bounds its wait for %s and restores the lock timeout",
  async (table) => {
    const { pool } = await createDatabase("empty");
    const db = drizzle({ client: pool });
    await migrate(db, {
      migrationsFolder: migrationsUpTo("0084_required_task_placement"),
    });
    const migration = readFileSync(
      join(migrationsFolder, "0085_outcome_decision.sql"),
      "utf8",
    );
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '4s'`);
      await tx.execute(
        sql`LOCK TABLE ${sql.identifier(table)} IN ROW EXCLUSIVE MODE`,
      );
      const blocked = pool.query(migration);
      await expect(blocked).rejects.toMatchObject({ code: "55P03" });
      await tx.execute(sql.raw(migration));
      expect((await tx.execute(sql`SHOW lock_timeout`)).rows).toEqual([
        { lock_timeout: "4s" },
      ]);
    });
  },
  15_000,
);
