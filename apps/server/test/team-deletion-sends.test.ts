import { ChatIntegration, WebhookWithSecret } from "@resolay/schema";
import pg from "pg";
import { expect, test } from "vitest";
import { dispatchOnce, fanOut, sendDue } from "../src/events/dispatcher.ts";
import { inboxCap } from "../src/events/inbox.ts";
import { dispatcherFor, send } from "./client.ts";
import {
  addAgent,
  changeVisibility,
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  holdQuery,
  settledBeforeTeardown,
} from "./held-locks.ts";
import {
  deviceOf,
  pushPerson,
  pushWorkspace,
  subscribe,
} from "./push-fixtures.ts";
import { startReceiver } from "./receiver.ts";
import {
  act,
  commentOn,
  inboxOf,
  lastSeq,
  newTask,
  patchTask,
  person,
  written,
} from "./task-fixtures.ts";

const hide =
  "UPDATE project SET deleted_at = now(), deletion_deadline = now() + interval '30 days' WHERE id = $1";
const restore =
  "UPDATE project SET deleted_at = NULL, deletion_deadline = NULL, skip_delivery_through_seq = (SELECT max(seq) FROM event) WHERE id = $1";

async function publicTeam(workspace: Workspace, key: string) {
  const team = await createProject(workspace, workspace.admin, key);
  expect(
    (await changeVisibility(workspace, workspace.admin, key, "public")).status,
  ).toBe(200);
  return team;
}

async function hook(workspace: Workspace, url: string, teamId?: string) {
  const scope = teamId
    ? { resource: "team", teamId }
    : { resource: "workspace" };
  const sent = await send(workspace.app, "POST", "/api/v1/webhooks", {
    as: workspace.admin,
    body: { ...scope, url, filter: { types: ["comment.created"] } },
  });
  expect(sent.status, sent.text).toBe(201);
  return WebhookWithSecret.parse(sent.body).id;
}

const paths = [
  "/hook/agent",
  "/hook/channel",
  "/hook/personal",
  "/hook/team",
  "/hook/workspace",
  "/push/device",
];
const phases = [
  "before fan-out",
  "after fan-out",
  "before retry",
  "restored before fan-out",
  "restored before send",
] as const;

test.each(phases)(
  "team, workspace and agent webhooks, both channels and push skip a deletion %s",
  async (phase) => {
    const workspace = await pushWorkspace();
    const { admin, pool, pushService: receiver } = workspace;
    const team = await publicTeam(workspace, "SEND");
    const reader = await pushPerson(workspace, "reader");
    const agent = await addAgent(workspace, "helper");
    for (const { id } of [reader, agent])
      await setMember(workspace, team.key, id);
    await subscribe(
      workspace,
      reader.credentials,
      deviceOf(receiver, "device"),
    );
    const task = await newTask(workspace, admin, {
      projectId: team.id,
      title: "Report",
    });
    await hook(workspace, `${receiver.url}/team`, team.id);
    await hook(workspace, `${receiver.url}/workspace`);
    await act(workspace, admin, "PUT", `/api/v1/agents/${agent.id}/webhook`, {
      url: `${receiver.url}/agent`,
    });
    await act(
      workspace,
      admin,
      "POST",
      "/api/v1/teams/SEND/chat-integrations",
      {
        url: `${receiver.url}/channel`,
        target: "discord",
        types: ["comment.created"],
      },
    );
    await act(
      workspace,
      reader.credentials,
      "POST",
      "/api/v1/me/chat-integrations",
      { url: `${receiver.url}/personal`, target: "discord", mentions: true },
    );
    const deps = dispatcherFor(workspace);
    await commentOn(workspace, admin, task.id, "@reader @helper report");
    const before = phase.endsWith("before fan-out");
    const received = () => receiver.received.map((r) => r.path).sort();
    if (!before) expect((await fanOut(deps.db)).queued).toBe(6);
    if (phase === "before retry") {
      receiver.respondWith(paths.map(() => ({ status: 500 })));
      await sendDue(deps);
      expect(received()).toEqual(paths);
      receiver.received.length = 0;
      for (const table of [
        "webhook_delivery",
        "chat_delivery",
        "push_delivery",
      ])
        await pool.query(`UPDATE ${table} SET next_attempt_at = now()`);
    }
    await pool.query(hide, [team.id]);
    if (phase.startsWith("restored")) await pool.query(restore, [team.id]);
    if (before) {
      expect((await fanOut(deps.db)).queued).toBe(0);
      expect((await pool.query("SELECT * FROM notification")).rows).toEqual([]);
    } else expect(await sendDue(deps)).toBe(paths.length);
    await dispatchOnce(deps);
    expect(received()).toEqual([]);
    if (!phase.startsWith("restored")) await pool.query(restore, [team.id]);
    await commentOn(workspace, admin, task.id, "@reader @helper new report");
    await dispatchOnce(deps);
    expect(received()).toEqual(paths);
  },
);

test.each(["deleted", "restored", "retried"] as const)(
  "team pings are skipped when %s",
  async (phase) => {
    const workspace = await setUpWorkspace();
    const { admin, app, pool } = workspace;
    const team = await publicTeam(workspace, "PING");
    const receiver = await startReceiver();
    const webhook = await hook(workspace, `${receiver.url}/team`, team.id);
    const channel = ChatIntegration.parse(
      (
        await send(app, "POST", "/api/v1/teams/PING/chat-integrations", {
          as: admin,
          body: { target: "discord", url: `${receiver.url}/channel` },
        })
      ).body,
    );
    const ping = async () => {
      await act(workspace, admin, "POST", `/api/v1/webhooks/${webhook}/ping`);
      await act(
        workspace,
        admin,
        "POST",
        `/api/v1/chat-integrations/${channel.id}/ping`,
      );
    };
    await ping();
    const deps = dispatcherFor(workspace);
    if (phase !== "deleted") await fanOut(deps.db);
    if (phase === "retried") {
      receiver.respondWith([{ status: 500 }, { status: 500 }]);
      expect(await sendDue(deps)).toBe(2);
      expect(receiver.received.splice(0)).toHaveLength(2);
      await pool.query(
        "UPDATE webhook_delivery SET next_attempt_at = now(); UPDATE chat_ping SET next_attempt_at = now()",
      );
    }
    await pool.query(hide, [team.id]);
    if (phase === "restored") {
      await pool.query("DELETE FROM chat_ping WHERE integration_id = $1", [
        channel.id,
      ]);
      await pool.query(restore, [team.id]);
    }
    expect((await fanOut(deps.db)).queued).toBe(0);
    await dispatchOnce(deps);
    expect(receiver.received).toEqual([]);
    if (phase !== "restored") await pool.query(restore, [team.id]);
    await ping();
    await dispatchOnce(deps);
    expect(receiver.received.map((r) => r.path).sort()).toEqual([
      "/hook/channel",
      "/hook/team",
    ]);
  },
);

test.each(["before fan-out", "after fan-out"] as const)(
  "a move checks both teams %s and only the event team sets the replay cutoff",
  async (phase) => {
    const workspace = await setUpWorkspace();
    const { admin, app, pool } = workspace;
    const home = await publicTeam(workspace, "HOME");
    const away = await publicTeam(workspace, "AWAY");
    const receiver = await startReceiver();
    const id = await hook(workspace, receiver.url);
    const deps = dispatcherFor(workspace);
    const write = async (projectId: string, moveTo?: string) => {
      const task = await newTask(workspace, admin, {
        projectId,
        title: "Report",
      });
      await commentOn(workspace, admin, task.id, "Update");
      const seq = await lastSeq(workspace);
      if (moveTo)
        written(
          await patchTask(workspace, admin, task.id, { projectId: moveTo }),
        );
      return seq;
    };
    const first = await write(home.id);
    const movedIn = await write(home.id, away.id);
    const movedOut = await write(away.id, home.id);
    const last = await write(home.id);
    const tail = await write(away.id);
    const before = phase === "before fan-out";
    if (!before) expect((await fanOut(deps.db)).queued).toBe(5);
    await pool.query(hide, [away.id]);
    expect((await fanOut(deps.db)).queued).toBe(before ? 2 : 0);
    const { rows } = await pool.query(
      "SELECT fanout_seq::int FROM webhook_subscription",
    );
    expect(rows).toEqual([{ fanout_seq: tail }]);
    await pool.query(restore, [away.id]);
    await dispatchOnce(deps);
    const deliveries = () =>
      receiver.received
        .map(
          (r) =>
            [
              Number(r.headers["resolay-event-seq"]),
              Number(r.headers["resolay-prev-seq"]),
            ] as const,
        )
        .sort(([a], [b]) => a - b);
    expect(deliveries()).toEqual([
      [first, 0],
      ...(before ? [] : [[movedIn, first]]),
      [last, before ? first : movedOut],
    ]);
    const replay = await send(app, "POST", `/api/v1/webhooks/${id}/replay`, {
      as: admin,
      body: { fromSeq: movedIn, toSeq: tail },
    });
    expect(replay.body).toEqual({ queued: 2 });
    await dispatchOnce(deps);
    expect(deliveries().map(([seq]) => seq)).toEqual([
      first,
      ...(before ? [] : [movedIn]),
      movedIn,
      last,
      last,
    ]);
  },
);

test("a move into a restored team preserves the original team's notices and replay", async () => {
  const workspace = await setUpWorkspace();
  const { admin, app, pool } = workspace;
  const source = await publicTeam(workspace, "HOME");
  const destination = await publicTeam(workspace, "AWAY");
  const reader = await person(workspace, "reader");
  for (const team of [source, destination])
    await setMember(workspace, team.key, reader.id);
  const receiver = await startReceiver();
  const hookId = await hook(workspace, receiver.url, source.id);
  const mention = async (title: string) => {
    const task = await newTask(workspace, admin, {
      projectId: source.id,
      title,
    });
    const comment = await commentOn(
      workspace,
      admin,
      task.id,
      "@reader Update",
    );
    return { task, comment, seq: await lastSeq(workspace) };
  };
  const moved = await mention("Moved");
  const stayed = await mention("Stayed");
  await pool.query(hide, [destination.id]);
  await pool.query(restore, [destination.id]);
  written(
    await patchTask(workspace, admin, moved.task.id, {
      projectId: destination.id,
    }),
  );
  const deps = dispatcherFor(workspace);
  await dispatchOnce(deps);
  expect
    .soft(
      (await inboxOf(workspace, reader.credentials)).map(
        (row) => row.comment?.id,
      ),
    )
    .toEqual([stayed.comment.id, moved.comment.id]);
  const received = () =>
    receiver.received
      .splice(0)
      .map((r) => Number(r.headers["resolay-event-seq"]))
      .sort((a, b) => a - b);
  expect.soft(received()).toEqual([moved.seq, stayed.seq]);
  const replay = await send(app, "POST", `/api/v1/webhooks/${hookId}/replay`, {
    as: admin,
    body: { fromSeq: moved.seq, toSeq: stayed.seq },
  });
  expect.soft(replay.body).toEqual({ queued: 2 });
  await dispatchOnce(deps);
  expect(received()).toEqual([moved.seq, stayed.seq]);
});

test("hidden reminders survive restore without counting toward the Inbox cap", async () => {
  const workspace = await setUpWorkspace();
  const { admin, pool } = workspace;
  const hidden = await publicTeam(workspace, "HIDE");
  const visible = await publicTeam(workspace, "SHOW");
  const reader = await person(workspace, "reader");
  for (const team of [hidden, visible])
    await setMember(workspace, team.key, reader.id);
  const reminder = await newTask(workspace, admin, {
    projectId: hidden.id,
    title: "Reminder",
  });
  const recent = await newTask(workspace, admin, {
    projectId: hidden.id,
    title: "Recent",
  });
  const task = await newTask(workspace, admin, {
    projectId: visible.id,
    title: "Active",
  });
  const until = new Date(Date.now() + 86400000).toISOString();
  await pool.query(
    `INSERT INTO notification (user_id, event_seq, type, task_id, created_at, snoozed_until_at)
     SELECT $1, -seq, 'taskNewComment', CASE WHEN seq = $2 THEN $3::uuid WHEN seq = 1 THEN $6::uuid ELSE $4::uuid END,
       now(), CASE WHEN seq = $2 THEN $5::timestamptz END
     FROM generate_series(1, $2::int) seq`,
    [reader.id, inboxCap, reminder.id, task.id, until, recent.id],
  );
  await pool.query(hide, [hidden.id]);
  for (const body of ["@reader First", "@reader Second", "@reader Third"])
    await commentOn(workspace, admin, task.id, body);
  await fanOut(dispatcherFor(workspace).db);
  expect
    .soft(
      (
        await pool.query(
          "SELECT event_seq::int FROM notification WHERE archived_at IS NOT NULL ORDER BY event_seq",
        )
      ).rows,
    )
    .toEqual([{ event_seq: 1 - inboxCap }]);
  await pool.query(restore, [hidden.id]);
  expect(await inboxOf(workspace, reader.credentials)).toContainEqual(
    expect.objectContaining({
      task: expect.objectContaining({ id: reminder.id }),
      snoozedUntilAt: until,
    }),
  );
});

test("Inbox actions skip hidden groups and preserve their state", async () => {
  const workspace = await setUpWorkspace();
  const { admin, app, pool } = workspace;
  const hidden = await publicTeam(workspace, "HIDE");
  const visible = await publicTeam(workspace, "SHOW");
  const reader = await person(workspace, "reader");
  const as = reader.credentials;
  for (const team of [hidden, visible]) {
    await setMember(workspace, team.key, reader.id);
    await newTask(workspace, admin, {
      projectId: team.id,
      title: team.key,
      assigneeId: reader.id,
    });
  }
  const deps = dispatcherFor(workspace);
  await fanOut(deps.db);
  const [shown, old] = await inboxOf(workspace, as);
  if (!shown || !old) throw new Error("Expected two notifications");
  const base = "/api/v1/notifications";
  const path = `${base}/${old.id}`;
  await pool.query(hide, [hidden.id]);
  expect((await send(app, "POST", `${path}/archive`, { as })).status).toBe(404);
  for (const body of [
    { read: true },
    { snoozedUntilAt: new Date(Date.now() + 60000).toISOString() },
  ])
    expect((await send(app, "PATCH", path, { as, body })).status).toBe(404);
  expect((await send(app, "POST", `${path}/restore`, { as })).status).toBe(404);
  expect(
    (
      await send(
        app,
        "POST",
        `/api/v1/tasks/${old.task.id}/notifications/read`,
        { as, body: { upToEventSeq: await lastSeq(workspace) } },
      )
    ).status,
  ).toBe(404);
  const bulk = (name: string) =>
    act(workspace, as, "POST", `${base}/${name}`, { upToId: shown.id });
  await bulk("read-all");
  expect(await inboxOf(workspace, as)).toMatchObject([
    { id: shown.id, readAt: expect.any(String) },
  ]);
  const state = async () =>
    (
      await pool.query(
        "SELECT read_at,archived_at,snoozed_until_at FROM notification WHERE id=$1",
        [old.id],
      )
    ).rows[0];
  expect(await state()).toEqual({
    read_at: null,
    archived_at: null,
    snoozed_until_at: null,
  });
  await pool.query("UPDATE notification SET read_at=now() WHERE id=$1", [
    old.id,
  ]);
  await bulk("archive-read");
  expect(await inboxOf(workspace, as)).toEqual([]);
  expect((await state()).archived_at).toBeNull();
  await pool.query("UPDATE notification SET archived_at=now()");
  await act(
    workspace,
    as,
    "POST",
    `${base}/${shown.id}/restore?archivedTogether=true`,
  );
  expect((await state()).archived_at).toBeInstanceOf(Date);
  await pool.query(restore, [hidden.id]);
  await act(workspace, as, "POST", `${path}/restore`);
  expect((await inboxOf(workspace, as)).map((row) => row.id)).toEqual([
    shown.id,
    old.id,
  ]);
});

test("the Inbox continues after a full batch of hidden events", async () => {
  const workspace = await setUpWorkspace();
  const { admin, pool } = workspace;
  const hidden = await publicTeam(workspace, "HIDE");
  const shown = await publicTeam(workspace, "SHOW");
  const reader = await person(workspace, "reader");
  for (const team of [hidden, shown])
    await setMember(workspace, team.key, reader.id);
  await newTask(workspace, admin, {
    projectId: hidden.id,
    title: "Hidden",
    assigneeId: reader.id,
  });
  const deps = dispatcherFor(workspace);
  const head = await lastSeq(workspace);
  await pool.query("UPDATE notification_fanout SET fanout_seq=$1", [head]);
  await pool.query(
    `INSERT INTO event(seq,type,actor_id,actor_kind,subject_type,subject_id,task_id,project_id,data,notifications)
    SELECT seq + n,type,actor_id,actor_kind,subject_type,subject_id,task_id,project_id,data,notifications
    FROM event CROSS JOIN generate_series(1,500) n WHERE seq=$1`,
    [head],
  );
  await pool.query("UPDATE event_log_head SET last_seq=last_seq+500");
  await newTask(workspace, admin, {
    projectId: shown.id,
    title: "Visible",
    assigneeId: reader.id,
  });
  await pool.query(hide, [hidden.id]);
  expect(await dispatchOnce(deps)).toBe(true);
  expect(await fanOut(deps.db)).toEqual({ queued: 1, more: false });
  expect(await inboxOf(workspace, reader.credentials)).toMatchObject([
    { task: { title: "Visible" } },
  ]);
  expect((await pool.query("SELECT * FROM notification")).rowCount).toBe(1);
});

test("a claimed replay checks the team again before the request starts", async () => {
  const workspace = await setUpWorkspace();
  const { admin, pool } = workspace;
  const team = await publicTeam(workspace, "SEND");
  const receiver = await startReceiver();
  const id = await hook(workspace, receiver.url);
  const task = await newTask(workspace, admin, {
    projectId: team.id,
    title: "Report",
  });
  await commentOn(workspace, admin, task.id, "Review");
  const deps = dispatcherFor(workspace);
  await dispatchOnce(deps);
  expect(receiver.received.splice(0)).toHaveLength(1);
  await act(workspace, admin, "POST", `/api/v1/webhooks/${id}/replay`, {
    fromSeq: await lastSeq(workspace),
  });
  const gate = holdQuery(
    workspace,
    (query) =>
      query.startsWith('update "webhook_delivery" set "next_attempt_at"'),
    pg.Client.prototype,
  );
  const sending = sendDue(deps);
  settledBeforeTeardown(sending);
  await Promise.race([
    gate.queried,
    sending.then(() => {
      throw new Error("Expected a replay claim");
    }),
  ]);
  await pool.query(hide, [team.id]);
  gate.resume();
  expect(await sending).toBe(1);
  expect(receiver.received).toEqual([]);
});

test.each(["replay", "fan-out"])(
  "%s skips a moved task after its removal",
  async (phase) => {
    const workspace = await setUpWorkspace();
    const { admin, app, pool } = workspace;
    const home = await publicTeam(workspace, "HOME");
    const away = await publicTeam(workspace, "AWAY");
    const reader = await person(workspace, "reader");
    for (const team of [home, away])
      await setMember(workspace, team.key, reader.id);
    const assigned = (title: string) =>
      newTask(workspace, admin, {
        projectId: home.id,
        title,
        assigneeId: reader.id,
      });
    const task = await assigned("Removed");
    await commentOn(workspace, admin, task.id, "Update");
    const seq = await lastSeq(workspace);
    written(await patchTask(workspace, admin, task.id, { projectId: away.id }));
    for (const table of ["comment", "task_change"])
      await pool.query(`DELETE FROM ${table} WHERE task_id = $1`, [task.id]);
    await pool.query("DELETE FROM task WHERE id = $1", [task.id]);
    for (const table of ["task_alias", "project_member", "status"])
      await pool.query(`DELETE FROM ${table} WHERE project_id = $1`, [away.id]);
    await pool.query("DELETE FROM project WHERE id = $1", [away.id]);
    const deps = dispatcherFor(workspace);
    if (phase === "replay") {
      const receiver = await startReceiver();
      const id = await hook(workspace, receiver.url, home.id);
      const replay = await send(app, "POST", `/api/v1/webhooks/${id}/replay`, {
        as: admin,
        body: { fromSeq: seq, toSeq: seq },
      });
      await sendDue(deps);
      expect(receiver.received).toEqual([]);
      expect(replay.body).toEqual({ queued: 0 });
    } else {
      await assigned("Next");
      await fanOut(deps.db);
      expect(await inboxOf(workspace, reader.credentials)).toMatchObject([
        { task: { title: "Next" } },
      ]);
      expect((await fanOut(deps.db)).queued).toBe(0);
    }
  },
);

test("a team deletion leaves another team's Inbox and webhook running", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const busy = await publicTeam(workspace, "BUSY");
  const open = await publicTeam(workspace, "OPEN");
  const reader = await person(workspace, "reader");
  for (const team of [busy, open])
    await setMember(workspace, team.key, reader.id);
  const receiver = await startReceiver();
  await hook(workspace, receiver.url, open.id);
  const task = await newTask(workspace, admin, {
    projectId: open.id,
    title: "Report",
    assigneeId: reader.id,
  });
  await commentOn(workspace, admin, task.id, "Update");
  const deps = dispatcherFor(workspace);
  await fanOut(deps.db);
  const [notice] = await inboxOf(workspace, reader.credentials);
  await newTask(workspace, admin, {
    projectId: busy.id,
    title: "Pending",
    assigneeId: reader.id,
  });
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT pg_advisory_xact_lock(1, 0)");
  await gate.query("SELECT FROM project WHERE id = $1 FOR UPDATE", [busy.id]);
  await gate.query(hide, [busy.id]);
  await act(
    workspace,
    reader.credentials,
    "PATCH",
    `/api/v1/notifications/${notice?.id}`,
    { read: true },
  );
  await dispatchOnce(deps);
  expect(receiver.received).toHaveLength(1);
  await gate.end("COMMIT");
  expect(await inboxOf(workspace, reader.credentials)).toMatchObject([
    { task: { id: task.id }, readAt: expect.any(String) },
  ]);
});
