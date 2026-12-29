import { randomUUID } from "node:crypto";
import { OutcomeNotice, OutcomeUpdate } from "@resolay/schema";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { z } from "zod";
import { database } from "../src/db/client.ts";
import { purgeDueTeams } from "../src/db/team-purge.ts";
import { fanOut, pruneExpired } from "../src/events/dispatcher.ts";
import { type Credentials, send } from "./client.ts";
import { createDatabase } from "./database.ts";
import {
  addAgent,
  agentToken,
  changeVisibility,
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { migrationsFolder, migrationsUpTo } from "./migrations-folder.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import { act, newTask, person, refused } from "./task-fixtures.ts";

const NoticeList = z.object({ data: z.array(OutcomeNotice) });

async function notices(w: Workspace, as: Credentials) {
  const answer = await send(w.app, "GET", "/api/v1/outcome-notices", { as });
  expect(answer.status, answer.text).toBe(200);
  expect(answer.headers.get("cache-control")).toBe("private, no-store");
  return NoticeList.parse(answer.body).data;
}

async function postUpdate(
  w: Workspace,
  as: Credentials,
  outcomeId: string,
  body: string,
  health: "onTrack" | "atRisk" | "offTrack" = "atRisk",
) {
  const answer = await send(
    w.app,
    "POST",
    `/api/v1/outcomes/${outcomeId}/updates`,
    {
      as,
      body: { health, body },
      headers: { "Idempotency-Key": randomUUID() },
    },
  );
  expect(answer.status, answer.text).toBe(201);
  return OutcomeUpdate.parse(answer.body);
}

async function editUpdate(
  w: Workspace,
  as: Credentials,
  outcomeId: string,
  updateId: string,
  version: number,
  body: Record<string, unknown>,
) {
  const answer = await send(
    w.app,
    "PATCH",
    `/api/v1/outcomes/${outcomeId}/updates/${updateId}`,
    { as, body, headers: { "If-Match": `"${version}"` } },
  );
  expect(answer.status, answer.text).toBe(200);
  return OutcomeUpdate.parse(answer.body);
}

test("new updates and edits notify readable active humans, handle lead promotion, and exclude writer, agents, suspended and unreadable people", async () => {
  const w = await setUpWorkspace();
  const team = await createProject(w, w.admin, "ENG");
  const writer = await person(w, "writer");
  const lead = await person(w, "lead");
  const ada = await person(w, "ada");
  const bob = await person(w, "bob");
  const outsider = await person(w, "outsider");
  const suspended = await person(w, "suspended");
  const bot = await addAgent(w, "helper");
  for (const actor of [writer, lead, ada, bob, suspended, bot]) {
    await setMember(w, team.key, actor.id);
  }
  await w.pool.query("UPDATE actor SET deactivated_at = now() WHERE id = $1", [
    suspended.id,
  ]);
  const project = result(
    await outcomes(w, w.admin).create({
      name: "Launch",
      leadTeamId: team.id,
      leadId: lead.id,
    }),
    201,
  );

  const first = await postUpdate(
    w,
    writer.credentials,
    project.id,
    "**Status**: @ada please check, cc @ada @writer @helper @suspended @outsider @unknown",
    "atRisk",
  );

  expect(await notices(w, writer.credentials)).toEqual([]);
  expect(await notices(w, bob.credentials)).toEqual([]);
  expect(await notices(w, outsider.credentials)).toEqual([]);
  expect(
    (
      await w.pool.query(
        "SELECT user_id FROM outcome_notice WHERE user_id = ANY($1::uuid[])",
        [[writer.id, bot.id, suspended.id, outsider.id]],
      )
    ).rows,
  ).toEqual([]);

  const adaNotices = await notices(w, ada.credentials);
  expect(adaNotices).toHaveLength(1);
  expect(adaNotices[0]).toMatchObject({
    kind: "mention",
    readAt: null,
    archivedAt: null,
    outcome: { id: project.id, name: "Launch" },
    update: {
      id: first.id,
      health: "atRisk",
      author: {
        id: writer.id,
        kind: "human",
        handle: "writer",
        displayName: "writer",
      },
      text: "Status: @ada please check, cc @ada @writer @helper @suspended @outsider @unknown",
    },
  });
  expect(adaNotices[0]?.update.excerpt).toContain("**Status**");

  const leadNotices = await notices(w, lead.credentials);
  expect(leadNotices).toHaveLength(1);
  expect(leadNotices[0]).toMatchObject({
    kind: "posted",
    readAt: null,
    outcome: { id: project.id, name: "Launch" },
    update: { id: first.id, health: "atRisk" },
  });

  const oldLeadId = leadNotices[0]?.id;
  const archivedLead = await send(
    w.app,
    "PATCH",
    `/api/v1/outcome-notices/${oldLeadId}`,
    { as: lead.credentials, body: { read: true, archived: true } },
  );
  expect(archivedLead.status).toBe(200);
  expect(OutcomeNotice.parse(archivedLead.body)).toMatchObject({
    readAt: expect.any(String),
    archivedAt: expect.any(String),
  });

  const between = await postUpdate(
    w,
    writer.credentials,
    project.id,
    "Progress update",
  );
  await editUpdate(w, writer.credentials, project.id, first.id, 1, {
    health: "offTrack",
  });
  expect((await notices(w, lead.credentials)).map((n) => n.update.id)).toEqual([
    between.id,
  ]);
  expect(await notices(w, bob.credentials)).toEqual([]);

  await editUpdate(w, writer.credentials, project.id, first.id, 2, {
    body: "Updated: @ada @bob @lead please review",
  });
  expect(await notices(w, ada.credentials)).toHaveLength(1);
  const bobNotices = await notices(w, bob.credentials);
  expect(bobNotices).toHaveLength(1);
  expect(bobNotices[0]).toMatchObject({ kind: "mention", readAt: null });

  const promotedLead = await notices(w, lead.credentials);
  expect(promotedLead).toHaveLength(2);
  expect(promotedLead[0]?.id).not.toBe(oldLeadId);
  expect(promotedLead[0]).toMatchObject({
    kind: "mention",
    readAt: null,
    archivedAt: null,
    update: { id: first.id },
  });
  expect(promotedLead[1]).toMatchObject({
    kind: "posted",
    readAt: null,
    update: { id: between.id },
  });
  refused(
    await send(w.app, "POST", "/api/v1/outcome-notices/read-all", {
      as: lead.credentials,
      body: { through: oldLeadId },
    }),
    "not-found",
  );
  refused(
    await send(w.app, "PATCH", `/api/v1/outcome-notices/${oldLeadId}`, {
      as: lead.credentials,
      body: { archived: true },
    }),
    "not-found",
  );
  expect(
    (await notices(w, lead.credentials)).map((n) => [
      n.update.id,
      n.readAt === null,
    ]),
  ).toEqual([
    [first.id, true],
    [between.id, true],
  ]);

  const leadMentionedOnPost = await postUpdate(
    w,
    writer.credentials,
    project.id,
    "@lead direct ping",
  );
  const leadAfter = await notices(w, lead.credentials);
  expect(leadAfter).toHaveLength(3);
  expect(leadAfter[0]).toMatchObject({
    kind: "mention",
    update: { id: leadMentionedOnPost.id },
  });

  const agentCreds = await agentToken(w, bot, ["read", "tasks:write"]);
  refused(
    await send(w.app, "GET", "/api/v1/outcome-notices", { as: agentCreds }),
    "humans-only",
  );
  refused(
    await send(w.app, "PATCH", `/api/v1/outcome-notices/${adaNotices[0]?.id}`, {
      as: agentCreds,
      body: { read: true },
    }),
    "humans-only",
  );
  refused(
    await send(w.app, "POST", "/api/v1/outcome-notices/read-all", {
      as: agentCreds,
      body: { through: adaNotices[0]?.id },
    }),
    "humans-only",
  );
});

test("mixed-team visibility, deleted updates, access loss and restoration, archive undo, and read-all through", async () => {
  const w = await setUpWorkspace();
  const open = await createProject(w, w.admin, "OPEN");
  const priv = await createProject(w, w.admin, "SECRET");
  expect((await changeVisibility(w, w.admin, open.key, "public")).status).toBe(
    200,
  );
  const visitor = await person(w, "visitor");
  const project = result(
    await outcomes(w, w.admin).create({
      name: "Shared Initiative",
      leadTeamId: priv.id,
      teamIds: [open.id],
    }),
    201,
  );

  const first = await postUpdate(w, w.admin, project.id, "@visitor update one");
  const second = await postUpdate(
    w,
    w.admin,
    project.id,
    "@visitor update two",
  );

  const raw = await send(w.app, "GET", "/api/v1/outcome-notices", {
    as: visitor.credentials,
  });
  expect(raw.status).toBe(200);
  expect(raw.text).not.toContain(priv.id);
  expect(raw.text).not.toContain("SECRET");
  const items = NoticeList.parse(raw.body).data;
  expect(items.map((n) => n.update.id)).toEqual([second.id, first.id]);

  const otherProject = result(
    await outcomes(w, w.admin).create({
      name: "Still Visible",
      leadTeamId: open.id,
    }),
    201,
  );
  const stayUnread = await postUpdate(
    w,
    w.admin,
    otherProject.id,
    "@visitor keep unread",
  );
  const third = await postUpdate(
    w,
    w.admin,
    project.id,
    "@visitor update three",
  );
  const readAll = await send(
    w.app,
    "POST",
    "/api/v1/outcome-notices/read-all",
    {
      as: visitor.credentials,
      body: { through: items[0]?.id },
    },
  );
  expect(readAll.status).toBe(204);
  const afterReadAll = await notices(w, visitor.credentials);
  expect(afterReadAll.map((n) => [n.update.id, n.readAt !== null])).toEqual([
    [third.id, false],
    [stayUnread.id, false],
    [second.id, true],
    [first.id, true],
  ]);

  const archived = await send(
    w.app,
    "PATCH",
    `/api/v1/outcome-notices/${afterReadAll[0]?.id}`,
    { as: visitor.credentials, body: { archived: true } },
  );
  expect(archived.status).toBe(200);
  expect(OutcomeNotice.parse(archived.body).archivedAt).not.toBeNull();
  expect(
    (await notices(w, visitor.credentials)).map((n) => n.update.id),
  ).toEqual([stayUnread.id, second.id, first.id]);

  const undone = await send(
    w.app,
    "PATCH",
    `/api/v1/outcome-notices/${afterReadAll[0]?.id}`,
    { as: visitor.credentials, body: { archived: false } },
  );
  expect(undone.status).toBe(200);
  expect(OutcomeNotice.parse(undone.body)).toMatchObject({
    archivedAt: null,
    readAt: null,
  });
  expect(await notices(w, visitor.credentials)).toHaveLength(4);

  const fourth = await postUpdate(w, w.admin, project.id, "@visitor temporary");
  const [fourthNotice] = await notices(w, visitor.credentials);
  const deleted = await send(
    w.app,
    "DELETE",
    `/api/v1/outcomes/${project.id}/updates/${fourth.id}`,
    { as: w.admin, headers: { "If-Match": '"1"' } },
  );
  expect(deleted.status).toBe(204);
  expect(
    (await notices(w, visitor.credentials)).map((n) => n.update.id),
  ).toEqual([third.id, stayUnread.id, second.id, first.id]);
  refused(
    await send(w.app, "PATCH", `/api/v1/outcome-notices/${fourthNotice?.id}`, {
      as: visitor.credentials,
      body: { read: false },
    }),
    "not-found",
  );
  refused(
    await send(w.app, "POST", "/api/v1/outcome-notices/read-all", {
      as: visitor.credentials,
      body: { through: fourthNotice?.id },
    }),
    "not-found",
  );
  expect(
    (await notices(w, visitor.credentials)).find(
      (n) => n.update.id === stayUnread.id,
    )?.readAt,
  ).toBeNull();

  const hiddenBoundary = afterReadAll[0]?.id;
  result(await outcomes(w, w.admin).edit(project.id, { teamIds: [priv.id] }));
  expect(
    (await notices(w, visitor.credentials)).map((n) => n.update.id),
  ).toEqual([stayUnread.id]);
  refused(
    await send(w.app, "PATCH", `/api/v1/outcome-notices/${hiddenBoundary}`, {
      as: visitor.credentials,
      body: { read: true },
    }),
    "not-found",
  );
  refused(
    await send(w.app, "POST", "/api/v1/outcome-notices/read-all", {
      as: visitor.credentials,
      body: { through: hiddenBoundary },
    }),
    "not-found",
  );
  expect((await notices(w, visitor.credentials))[0]?.readAt).toBeNull();

  result(
    await outcomes(w, w.admin).edit(project.id, {
      teamIds: [priv.id, open.id],
    }),
  );
  const restored = await notices(w, visitor.credentials);
  expect(restored.map((n) => [n.update.id, n.readAt !== null])).toEqual([
    [third.id, false],
    [stayUnread.id, false],
    [second.id, true],
    [first.id, true],
  ]);

  await w.pool.query(
    "UPDATE project SET deleted_at = now(), deletion_deadline = now() + interval '30 days' WHERE id = $1",
    [open.id],
  );
  expect(await notices(w, visitor.credentials)).toEqual([]);
  await w.pool.query(
    "UPDATE project SET deleted_at = NULL, deletion_deadline = NULL WHERE id = $1",
    [open.id],
  );
  expect(await notices(w, visitor.credentials)).toHaveLength(4);
});

test("a failed notice PATCH when access is revoked leaves the notice unread", async () => {
  const w = await setUpWorkspace();
  const secret = await createProject(w, w.admin, "PRIV");
  const reader = await person(w, "reader");
  await setMember(w, secret.key, reader.id);
  const project = result(
    await outcomes(w, w.admin).create({ name: "Vault", leadTeamId: secret.id }),
    201,
  );
  await postUpdate(w, w.admin, project.id, "@reader check");
  const [anchor] = await notices(w, reader.credentials);
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const query = w.pool.query.bind(w.pool) as (...args: unknown[]) => unknown;
  let paused = false;
  using spy = vi.spyOn(w.pool, "query").mockImplementation(((
    ...args: unknown[]
  ) => {
    const first = args[0];
    const text =
      typeof first === "string"
        ? first
        : first && typeof first === "object" && "text" in first
          ? first.text
          : undefined;
    if (
      !paused &&
      typeof text === "string" &&
      text.includes("jsonb_build_object")
    ) {
      paused = true;
      arrived.resolve();
      return released.promise.then(() => query(...args));
    }
    return query(...args);
  }) as typeof w.pool.query);
  const patch = send(w.app, "PATCH", `/api/v1/outcome-notices/${anchor?.id}`, {
    as: reader.credentials,
    body: { read: true },
  });
  try {
    await arrived.promise;
    const revoked = await send(
      w.app,
      "DELETE",
      `/api/v1/projects/${secret.key}/members/${reader.id}`,
      { as: w.admin },
    );
    expect(revoked.status).toBe(204);
  } finally {
    released.resolve();
    spy.mockRestore();
  }
  refused(await patch, "not-found");
  await setMember(w, secret.key, reader.id);
  expect((await notices(w, reader.credentials))[0]?.readAt).toBeNull();
});

test("newest 100 cap, cleanup retention, team purge cascade, query plan, and previous-version compatibility", async () => {
  const w = await setUpWorkspace();
  const team = await createProject(w, w.admin, "OPS");
  const ada = await person(w, "ada");
  await setMember(w, team.key, ada.id);
  const project = result(
    await outcomes(w, w.admin).create({ name: "Core", leadTeamId: team.id }),
    201,
  );
  const authorId = (
    await w.pool.query<{ id: string }>(
      "SELECT id FROM actor WHERE kind = 'human' AND handle <> 'ada' LIMIT 1",
    )
  ).rows[0]?.id;
  await w.pool.query(
    `WITH extra_teams AS (
       INSERT INTO outcome_team (outcome_id, team_id)
       SELECT uuidv7(), $1 FROM generate_series(1, 30) RETURNING outcome_id, team_id
     ), extra_projects AS (
       INSERT INTO outcome (id, lead_team_id, name)
       SELECT outcome_id, team_id, 'Other' FROM extra_teams RETURNING id
     ), other_updates AS (
       INSERT INTO outcome_update (outcome_id, author_id, health, body, created_at)
       SELECT id, $2, 'onTrack', 'Noise ' || n, now() - n * interval '1 minute'
       FROM extra_projects CROSS JOIN generate_series(1, 100) AS n RETURNING id, created_at
     ), other_notices AS (
       INSERT INTO outcome_notice (user_id, outcome_update_id, kind, created_at)
       SELECT $2, id, 'posted', created_at FROM other_updates
     ), archived_notices AS (
       INSERT INTO outcome_notice (user_id, outcome_update_id, kind, created_at, archived_at)
       SELECT $3, id, 'posted', created_at, now() FROM other_updates
     ), updates AS (
       INSERT INTO outcome_update (outcome_id, author_id, health, body, created_at)
       SELECT $4, $2, 'onTrack', 'Update ' || n, now() - (106 - n) * interval '1 second'
       FROM generate_series(1, 105) AS n RETURNING id, created_at
     )
     INSERT INTO outcome_notice (user_id, outcome_update_id, kind, created_at)
     SELECT $3, id, 'mention', created_at FROM updates`,
    [team.id, authorId, ada.id, project.id],
  );
  await w.pool.query(
    "ANALYZE outcome_notice; ANALYZE outcome_update; ANALYZE outcome; ANALYZE outcome_team",
  );

  using spy = vi.spyOn(pg.Client.prototype, "query");
  const listed = await notices(w, ada.credentials);
  expect(listed).toHaveLength(100);
  expect(listed[0]?.update.text).toBe("Update 105");
  expect(listed[99]?.update.text).toBe("Update 6");
  const calls: ReadonlyArray<readonly unknown[]> = spy.mock.calls;
  const noticeSql = calls.flatMap(([config, params]) =>
    config &&
    typeof config === "object" &&
    "text" in config &&
    typeof config.text === "string" &&
    config.text.includes("outcome_notice") &&
    Array.isArray(params)
      ? [{ text: config.text, params }]
      : [],
  );
  expect(noticeSql).toHaveLength(1);
  const plan = await w.pool.query<{ "QUERY PLAN": string }>(
    `EXPLAIN (ANALYZE, BUFFERS) ${noticeSql[0]?.text}`,
    noticeSql[0]?.params,
  );
  const planText = plan.rows.map((r) => r["QUERY PLAN"]).join("\n");
  process.stdout.write(`Outcome notices query plan:\n${planText}\n`);
  expect(planText).toContain("outcome_notice_user_active");
  expect(planText).not.toContain("Sort ");

  const off = { desktop: false, mobile: false, email: false };
  await act(w, ada.credentials, "PATCH", "/api/v1/me/notification-settings", {
    notificationCategoryPreferences: { mentions: off, statusChanges: off },
    notificationChannelPreferences: off,
  });
  const afterOff = await postUpdate(w, w.admin, project.id, "@ada still shown");
  expect((await notices(w, ada.credentials))[0]?.update.id).toBe(afterOff.id);

  const task = await newTask(w, w.admin, {
    projectId: team.id,
    title: "Unchanged notifications",
    assigneeId: ada.id,
  });
  await fanOut(database(w.pool));
  const taskNotifications = await send(w.app, "GET", "/api/v1/notifications", {
    as: ada.credentials,
  });
  expect(taskNotifications.status).toBe(200);
  expect(taskNotifications.body).toMatchObject({
    data: [{ task: { id: task.id } }],
  });

  await w.pool.query(
    `UPDATE outcome_notice SET archived_at = now() - interval '91 days' WHERE id = $1`,
    [listed[10]?.id],
  );
  await w.pool.query(
    `UPDATE outcome_notice SET archived_at = now() - interval '89 days' WHERE id = $1`,
    [listed[11]?.id],
  );
  await w.pool.query(
    `UPDATE outcome_notice SET created_at = now() - interval '366 days' WHERE id = $1`,
    [listed[12]?.id],
  );
  await pruneExpired(database(w.pool));
  const remaining = await w.pool.query<{ id: string }>(
    "SELECT id FROM outcome_notice WHERE id = ANY($1::uuid[])",
    [[listed[10]?.id, listed[11]?.id, listed[12]?.id]],
  );
  expect(remaining.rows.map((r) => r.id)).toEqual([listed[11]?.id]);

  await w.pool.query(
    `UPDATE project SET deleted_at = now() - interval '31 days',
       deletion_deadline = now() - interval '1 day', deletion_generation = 1
     WHERE id = $1`,
    [team.id],
  );
  await purgeDueTeams(database(w.pool));
  expect(
    (await w.pool.query("SELECT count(*)::int AS c FROM outcome_notice")).rows,
  ).toEqual([{ c: 0 }]);
});

test("migration 0076 preserves existing rows and previous-version queries keep working alongside outcome notices", async () => {
  const { pool } = await createDatabase("empty");
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0075_task_duplicate"),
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
    "INSERT INTO task (id, project_id, number, title, status_id, creator_id) VALUES ($1, $2, 1, 'Existing', $3, $4)",
    [place?.id, team?.id, status?.id, ada?.id],
  );
  await pool.query(
    "INSERT INTO notification (user_id, event_seq, type, task_id, created_at) VALUES ($1, 1, 'taskAssignedToYou', $2, now())",
    [ada?.id, place?.id],
  );
  const before = (await pool.query("SELECT * FROM notification")).rows;

  await migrate(db, { migrationsFolder });
  expect((await pool.query("SELECT * FROM notification")).rows).toEqual(before);

  const outcomeId = randomUUID();
  await pool.query(
    `WITH link AS (
       INSERT INTO outcome_team (outcome_id, team_id) VALUES ($1, $2) RETURNING outcome_id, team_id
     )
     INSERT INTO outcome (id, name, lead_team_id) SELECT outcome_id, 'Launch', team_id FROM link`,
    [outcomeId, team?.id],
  );
  const {
    rows: [upd],
  } = await pool.query<{ id: string }>(
    "INSERT INTO outcome_update (outcome_id, author_id, health, body) VALUES ($1, $2, 'onTrack', 'Ship') RETURNING id",
    [outcomeId, ada?.id],
  );
  await pool.query(
    "INSERT INTO outcome_notice (user_id, outcome_update_id, kind) VALUES ($1, $2, 'mention')",
    [ada?.id, upd?.id],
  );
  await expect(
    pool.query(
      "INSERT INTO outcome_notice (user_id, outcome_update_id, kind) VALUES ($1, $2, 'invalid')",
      [ada?.id, upd?.id],
    ),
  ).rejects.toMatchObject({ constraint: "outcome_notice_kind" });
  expect((await pool.query("SELECT * FROM notification")).rows).toEqual(before);
});
