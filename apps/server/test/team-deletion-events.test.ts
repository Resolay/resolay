import {
  AuditEntry,
  ChatIntegration,
  Event,
  EventsPage,
  type Project,
  page,
  WebhookWithSecret,
} from "@resolay/schema";
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { database } from "../src/db/client.ts";
import { projectAccessChanged } from "../src/events/actor-events.ts";
import { dispatchOnce } from "../src/events/dispatcher.ts";
import { fanOutNotifications } from "../src/events/inbox.ts";
import {
  newEvent,
  systemActor,
  transactWithEvents,
} from "../src/events/log.ts";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { type Credentials, dispatcherFor, send } from "./client.ts";
import {
  addAgent,
  addUser,
  adminId,
  agentToken,
  changeVisibility,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { startReceiver } from "./receiver.ts";
import {
  act,
  lastSeq,
  newTask,
  patchTask,
  person,
  refused,
  written,
} from "./task-fixtures.ts";

const deleted = "project.deleted";
const restored = "project.restored";
const purged = "project.purged";
const lifecycle = [deleted, restored, purged] as const;
const lifecycleQuery = `types=${lifecycle.join(",")}`;
const deadline = "2027-01-28T00:00:00.000Z";

async function listed(
  workspace: Workspace,
  as: Credentials,
  after: number,
  query: string,
  narrowed = false,
) {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/events?after=${after}&${query}`,
    { as, headers: narrowed ? { "Resolay-Client": "mcp" } : {} },
  );
  expect(sent.status, sent.text).toBe(200);
  return EventsPage.parse(sent.body);
}

async function transition(
  workspace: Workspace,
  team: Project,
  type: (typeof lifecycle)[number],
  by: string,
  agent?: { id: string; kind: "agent" },
) {
  const db = database(workspace.pool);
  const actor =
    type === purged
      ? await systemActor(db)
      : { id: by, kind: "human" as const };
  const subject = { type: "project", id: team.id } as const;
  const data = { teamId: team.id };
  const result = await transactWithEvents(db, async (tx) => {
    await tx.execute(
      type === restored
        ? sql`UPDATE project SET deleted_at = NULL, deletion_deadline = NULL WHERE id = ${team.id}`
        : type === purged
          ? sql`UPDATE project SET removal_started_at = deletion_deadline, removal_finished_at = deletion_deadline WHERE id = ${team.id}`
          : sql`UPDATE project SET deleted_at = ${deadline}::timestamptz - interval '30 days', deletion_deadline = ${deadline}::timestamptz WHERE id = ${team.id}`,
    );
    const event =
      type === deleted
        ? newEvent(
            type,
            actor,
            subject,
            { ...data, deletionDeadline: deadline },
            team.id,
          )
        : newEvent(type, actor, subject, data, team.id);
    const access = agent
      ? projectAccessChanged(
          actor,
          agent,
          type === restored ? { added: team.id } : { removed: team.id },
        )
      : [];
    return { result: undefined, events: [event, ...access] };
  });
  return result.seqs[0] as number;
}

test.each(["public", "private"] as const)(
  "team lifecycle events follow retained access, public periods and credential authority for %s teams",
  async (visibility) => {
    const workspace = await setUpWorkspace();
    const { admin, pool } = workspace;
    const ownerId = await adminId(workspace);
    const member = await person(workspace, "member");
    const visitor = await person(workspace, "visitor");
    const former = await person(workspace, "former");
    const inactive = await person(workspace, "inactive");
    const deactivate = () =>
      act(workspace, admin, "PATCH", `/api/v1/users/${inactive.id}`, {
        deactivated: true,
      });
    if (visibility === "private") await deactivate();
    const adminVisitor = await adminWhoIsNotAnOwner(workspace, "admin-visitor");
    const unjoinedOwner = await addUser(workspace, "unjoined-owner", "admin");
    const agent = await addAgent(workspace, "agent");
    const agentKey = await agentToken(workspace, agent);
    const token = await personalToken(workspace, member.credentials, ["read"]);
    const ownerKey = await personalToken(workspace, admin, ["read"]);
    const unjoinedOwnerKey = await personalToken(
      workspace,
      unjoinedOwner.credentials,
      ["read"],
    );
    const team = await createProject(
      workspace,
      admin,
      visibility === "public" ? "OPEN" : "CLOSED",
    );
    expect(
      (await changeVisibility(workspace, admin, team.key, visibility)).status,
    ).toBe(200);
    for (const reader of [member, former, inactive]) {
      if (visibility === "private" && reader === inactive) {
        await pool.query(
          "INSERT INTO project_member (project_id, actor_id) VALUES ($1, $2)",
          [team.id, reader.id],
        );
      } else {
        await setMember(workspace, team.key, reader.id);
      }
    }
    await setMember(workspace, team.key, agent.id);
    await act(
      workspace,
      admin,
      "DELETE",
      `/api/v1/projects/${team.key}/members/${former.id}`,
    );
    if (visibility === "public") await deactivate();
    const start = await lastSeq(workspace);
    const deletion = await transition(workspace, team, deleted, ownerId);
    await fanOutNotifications(database(pool));
    for (const [reader, canRead, narrow] of [
      [admin, true],
      [unjoinedOwner.credentials, visibility === "public"],
      [member.credentials, true],
      [adminVisitor.credentials, visibility === "public"],
      [visitor.credentials, visibility === "public"],
      [former.credentials, visibility === "public"],
      [token, true, true],
      [agentKey, true],
      [ownerKey, true, true],
      [unjoinedOwnerKey, false, true],
    ] as const) {
      const page = await listed(
        workspace,
        reader,
        start,
        lifecycleQuery,
        narrow,
      );
      expect(page.lastSeq).toBe(deletion);
      expect(page.data.map(({ type }) => type)).toEqual(
        canRead ? [deleted] : [],
      );
      if (canRead) {
        expect(page.data[0]).toMatchObject({
          subject: { type: "project", id: team.id },
          taskId: null,
          data: { teamId: team.id, deletionDeadline: deadline },
        });
        expect(page.data[0]?.data).toEqual({
          teamId: team.id,
          deletionDeadline: deadline,
        });
      }
      const changes = await listed(
        workspace,
        reader,
        start,
        "changesOnly=true",
        narrow,
      );
      expect(changes).toEqual({
        data: [],
        lastSeq: deletion,
        changed: canRead,
      });
    }
    const visitorKey = await personalToken(workspace, visitor.credentials, [
      "read",
    ]);
    expect(
      (await listed(workspace, visitorKey, start, lifecycleQuery, true)).data,
    ).toEqual([]);
    expect(
      (
        await send(workspace.app, "GET", `/api/v1/events?after=${start}`, {
          as: inactive.credentials,
        })
      ).status,
    ).toBe(401);

    const restoration = await transition(workspace, team, restored, ownerId);
    await fanOutNotifications(database(pool));
    for (const [reader, canRead] of [
      [admin, true],
      [unjoinedOwner.credentials, visibility === "public"],
      [member.credentials, true],
      [agentKey, true],
      [visitor.credentials, visibility === "public"],
      [former.credentials, visibility === "public"],
    ] as const) {
      const page = await listed(workspace, reader, start, lifecycleQuery);
      expect(page.data.map(({ type }) => type)).toEqual(
        canRead ? [deleted, restored] : [],
      );
      const changes = await listed(
        workspace,
        reader,
        deletion,
        "changesOnly=true",
      );
      expect(changes).toEqual({
        data: [],
        lastSeq: restoration,
        changed: canRead,
      });
    }

    const flipped = visibility === "public" ? "private" : "public";
    expect(
      (await changeVisibility(workspace, admin, team.key, flipped)).status,
    ).toBe(200);
    expect(
      (await listed(workspace, visitor.credentials, start, lifecycleQuery))
        .data,
    ).toEqual([]);
    await transition(workspace, team, deleted, ownerId);
    const removal = await transition(workspace, team, purged, ownerId);
    const result = await listed(workspace, admin, start, lifecycleQuery);
    expect(result).toEqual({ data: [], lastSeq: removal });
    const { rows } = await pool.query(
      "select type, actor_kind, data from event where project_id=$1 and seq>$2 and type=any($3) order by seq",
      [team.id, start, lifecycle],
    );
    expect(rows.map(({ type }) => type)).toEqual([
      deleted,
      restored,
      deleted,
      purged,
    ]);
    expect(rows.at(-1)).toMatchObject({
      actor_kind: "system",
      data: { teamId: team.id },
    });
    for (const reader of [member, visitor, former, adminVisitor]) {
      expect(
        await listed(workspace, reader.credentials, start, lifecycleQuery),
      ).toEqual({
        data: [],
        lastSeq: removal,
      });
    }
    expect(
      (await listed(workspace, ownerKey, start, lifecycleQuery, true)).data,
    ).toEqual([]);
    expect(
      (await listed(workspace, agentKey, start, lifecycleQuery)).data,
    ).toEqual([]);
    expect(
      (
        await listed(
          workspace,
          unjoinedOwner.credentials,
          start,
          lifecycleQuery,
        )
      ).data,
    ).toEqual(result.data);
  },
);

test("old events follow both the recorded team and the current task team through deletion and restoration", async () => {
  const workspace = await setUpWorkspace();
  const { admin, app, pool } = workspace;
  const ownerId = await adminId(workspace);
  const member = await person(workspace, "member");
  const visitor = await person(workspace, "visitor");
  const former = await person(workspace, "former");
  const home = await createProject(workspace, admin, "HOME");
  const away = await createProject(workspace, admin, "AWAY");
  for (const team of [home, away]) {
    await setMember(workspace, team.key, member.id);
    await setMember(workspace, team.key, former.id);
    expect(
      (await changeVisibility(workspace, admin, team.key, "public")).status,
    ).toBe(200);
  }
  const receiver = await startReceiver();
  const hook = WebhookWithSecret.parse(
    (
      await send(app, "POST", "/api/v1/webhooks", {
        as: admin,
        body: {
          resource: "workspace",
          url: receiver.url,
          filter: { types: ["task.*", "project.member_removed"] },
        },
      })
    ).body,
  );
  const start = await lastSeq(workspace);
  const make = (team: Project, title: string) =>
    newTask(workspace, member.credentials, { projectId: team.id, title });
  const movedIn = await make(home, "Moved in");
  const movedOut = await make(away, "Moved out");
  const move = async (id: string, team: Project) =>
    written(
      await patchTask(workspace, member.credentials, id, {
        projectId: team.id,
      }),
    );
  await move(movedIn.id, away);
  await move(movedOut.id, home);
  await act(
    workspace,
    admin,
    "DELETE",
    `/api/v1/projects/${away.key}/members/${former.id}`,
  );
  const visible = await newTask(workspace, member.credentials, {
    projectId: home.id,
    title: "Visible",
    blockedBy: [movedIn.id],
  });
  written(
    await patchTask(workspace, member.credentials, visible.id, {
      assigneeId: member.id,
    }),
  );
  const tail = await make(away, "Hidden tail");
  const stop = await lastSeq(workspace);
  const query =
    "types=task.created,task.updated,task.assigned,project.member_removed";
  const records = (data: Event[]) =>
    data.map(({ type, taskId }) => [type, taskId]);
  const available = [
    ["task.updated", movedOut.id],
    ["task.created", visible.id],
    ["task.updated", visible.id],
    ["task.assigned", visible.id],
  ];
  const all = [
    ["task.created", movedIn.id],
    ["task.created", movedOut.id],
    ["task.updated", movedIn.id],
    available[0],
    ["project.member_removed", null],
    ...available.slice(1),
    ["task.created", tail.id],
  ];
  const graph = (events: Event[]) => {
    const event = events.find((row) => row.type === "task.assigned");
    return event?.data.context?.graph.blockers;
  };
  const replay = async () =>
    send(app, "POST", `/api/v1/webhooks/${hook.id}/replay`, {
      as: admin,
      body: { fromSeq: start + 1, toSeq: stop },
    });
  const memberPage = await listed(workspace, member.credentials, start, query);
  expect(records(memberPage.data)).toEqual(all);
  expect(graph(memberPage.data)).toEqual([
    expect.objectContaining({ id: movedIn.id, projectId: away.id }),
  ]);
  await transition(workspace, away, deleted, ownerId);
  const head = await lastSeq(workspace);
  for (const reader of [
    admin,
    member.credentials,
    visitor.credentials,
    former.credentials,
  ]) {
    const eventPage = await listed(workspace, reader, start, query);
    expect(records(eventPage.data)).toEqual(available);
    expect(eventPage.lastSeq).toBe(head);
    expect(graph(eventPage.data)).toEqual([{ id: movedIn.id, hidden: true }]);
  }
  const first = await listed(workspace, admin, start, `${query}&limit=1`);
  expect(records(first.data)).toEqual(available.slice(0, 1));
  expect(first.lastSeq).toBeGreaterThan(start + 3);
  const middle = await listed(
    workspace,
    admin,
    first.lastSeq,
    `${query}&limit=3`,
  );
  expect(records(middle.data)).toEqual(available.slice(1));
  const end = await listed(
    workspace,
    admin,
    middle.lastSeq,
    `${query}&limit=1`,
  );
  expect(end).toEqual({ data: [], lastSeq: head });
  expect((await replay()).body).toEqual({ queued: available.length });
  await pool.query(
    "UPDATE webhook_subscription SET fanout_seq = $1 WHERE id = $2",
    [head, hook.id],
  );
  await dispatchOnce(dispatcherFor(workspace));
  const pushed = receiver.received
    .map(({ body }) => Event.parse(JSON.parse(body)))
    .sort((a, b) => a.seq - b.seq);
  expect(records(pushed)).toEqual(available);
  expect(graph(pushed)).toEqual([{ id: movedIn.id, hidden: true }]);

  await transition(workspace, away, restored, ownerId);
  for (const reader of [
    admin,
    member.credentials,
    visitor.credentials,
    former.credentials,
  ]) {
    expect(
      records((await listed(workspace, reader, start, query)).data),
    ).toEqual(all);
  }
  expect((await replay()).body).toEqual({ queued: all.length });
  expect(
    (await changeVisibility(workspace, admin, away.key, "private")).status,
  ).toBe(200);
  for (const [reader, projects] of [
    [admin, all],
    [member.credentials, all],
    [visitor.credentials, [all[0], ...available]],
    [
      former.credentials,
      [
        all[0],
        available[0],
        ["project.member_removed", null],
        ...available.slice(1),
      ],
    ],
  ] as const) {
    expect(
      records((await listed(workspace, reader, start, query)).data),
    ).toEqual(projects);
  }
  await transition(workspace, away, deleted, ownerId);
  for (const reader of [
    admin,
    member.credentials,
    visitor.credentials,
    former.credentials,
  ]) {
    expect(
      records((await listed(workspace, reader, start, query)).data),
    ).toEqual(available);
  }
  await transition(workspace, away, purged, ownerId);
  await pool.query("DELETE FROM dependency WHERE blocker_id = $1", [
    movedIn.id,
  ]);
  await pool.query("DELETE FROM task_change WHERE task_id = $1", [movedIn.id]);
  await pool.query("DELETE FROM task WHERE id = $1", [movedIn.id]);
  const afterRemoval = await listed(workspace, admin, start, query);
  expect(records(afterRemoval.data)).toEqual(available);
  expect(graph(afterRemoval.data)).toEqual([{ id: movedIn.id, hidden: true }]);
  expect((await replay()).body).toEqual({ queued: available.length });
  await pool.query("DELETE FROM event WHERE seq <= $1", [stop]);
  const expired = await send(
    app,
    "GET",
    `/api/v1/events?after=${start}&${query}`,
    { as: admin },
  );
  expect(refused(expired, "events-pruned").oldestSeq).toBe(stop + 1);
  expect((await listed(workspace, admin, stop, query)).data).toEqual([]);
});

test("team lifecycle events stay off webhooks and channels while agent access still goes to the agent", async () => {
  const workspace = await setUpWorkspace();
  const { admin, app, pool } = workspace;
  const ownerId = await adminId(workspace);
  const team = await createProject(workspace, admin, "OPEN");
  expect(
    (await changeVisibility(workspace, admin, team.key, "public")).status,
  ).toBe(200);
  const reader = await person(workspace, "reader");
  const agent = await addAgent(workspace, "agent");
  const agentHook = await startReceiver();
  await act(workspace, admin, "PUT", `/api/v1/agents/${agent.id}/webhook`, {
    url: agentHook.url,
  });
  const start = await lastSeq(workspace);
  const hooks = [];
  for (const [resource, types] of [
    ["workspace", []],
    ["workspace", lifecycle],
    ["team", ["project.*"]],
  ] as const) {
    const receiver = await startReceiver();
    const hook = await send(app, "POST", "/api/v1/webhooks", {
      as: admin,
      body: {
        resource,
        ...(resource === "team" ? { teamId: team.id } : {}),
        url: receiver.url,
        filter: { types },
      },
    });
    expect(hook.status, hook.text).toBe(201);
    hooks.push(receiver);
  }
  const receiver = await startReceiver();
  const integration = ChatIntegration.parse(
    (
      await send(app, "POST", "/api/v1/me/chat-integrations", {
        as: admin,
        body: { target: "discord", url: receiver.url, mentions: true },
      })
    ).body,
  );
  await setMember(workspace, team.key, agent.id);
  const deps = dispatcherFor(workspace);
  await dispatchOnce(deps);
  await setMember(workspace, team.key, reader.id);
  for (const type of [deleted, restored, deleted, purged] as const) {
    const seq = await transition(
      workspace,
      team,
      type,
      ownerId,
      type === purged ? undefined : agent,
    );
    if (type === restored)
      await pool.query(
        "UPDATE project SET skip_delivery_through_seq = $1 WHERE id = $2",
        [seq, team.id],
      );
    await pool.query(
      "UPDATE event SET involved_actor_ids = ARRAY[$1]::uuid[], notified_actor_ids = ARRAY[$2]::uuid[], notifies_channel = true WHERE seq = $3",
      [agent.id, ownerId, seq],
    );
    await dispatchOnce(deps);
  }
  const typesAfter = (posted: typeof agentHook) =>
    posted.received
      .map(({ body }) => Event.parse(JSON.parse(body)))
      .filter(({ seq }) => seq > start)
      .map(({ type }) => type);
  expect(typesAfter(agentHook)).toEqual(
    Array(4).fill("agent.project_access_changed"),
  );
  expect(
    agentHook.received.map(({ body }) => JSON.parse(body).data),
  ).toMatchObject([
    { addedProjectIds: [team.id] },
    { removedProjectIds: [team.id] },
    { addedProjectIds: [team.id] },
    { removedProjectIds: [team.id] },
  ]);
  expect(hooks.map(typesAfter)).toEqual([
    ["project.member_added"],
    [],
    ["project.member_added"],
  ]);
  expect(receiver.received).toEqual([]);
  expect(
    (
      await pool.query(
        "SELECT event_seq FROM chat_delivery WHERE integration_id = $1",
        [integration.id],
      )
    ).rows,
  ).toEqual([]);
});

test("only workspace owners read team lifecycle audit records and the system is named as the actor of removal", async () => {
  const workspace = await setUpWorkspace();
  const { admin, app, pool } = workspace;
  const ownerId = await adminId(workspace);
  const otherAdmin = await adminWhoIsNotAnOwner(workspace, "other-admin");
  const team = await createProject(workspace, admin, "TEAM");
  const system = await systemActor(database(pool));
  const actions = ["teamDelete", "teamRestore", "teamPurge"] as const;
  for (const [index, action] of actions.entries()) {
    await pool.query(
      "INSERT INTO auth_audit (action, actor_id, outcome, at, detail) VALUES ($1, $2, 'success', now() + $3::int * interval '1 second', $4)",
      [
        action,
        action === "teamPurge" ? system.id : ownerId,
        index,
        { teamId: team.id, deletionDeadline: deadline, extra: "Extra data" },
      ],
    );
  }
  const url = `/api/v1/audit-entries?type=${actions.join(",")}`;
  const sent = await send(app, "GET", url, { as: admin });
  expect(sent.status, sent.text).toBe(200);
  const { data } = page(AuditEntry).parse(sent.body);
  expect(
    data.map(({ type, actor, systemActorId }) => [
      type,
      actor?.id,
      systemActorId,
    ]),
  ).toEqual([
    ["teamPurge", undefined, system.id],
    ["teamRestore", ownerId, undefined],
    ["teamDelete", ownerId, undefined],
  ]);
  for (const { metadata } of data) {
    expect(metadata).toEqual({
      teamId: team.id,
      deletionDeadline: deadline,
      outcome: "success",
    });
  }
  const denied = await send(app, "GET", url, { as: otherAdmin.credentials });
  expect(denied.status).toBe(403);
});
