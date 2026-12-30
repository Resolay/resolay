import { randomUUID } from "node:crypto";
import {
  ConnectionEvent,
  Event,
  EventsPage,
  page,
  TaskWriteResult,
} from "@resolay/schema";
import { describe, expect, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import { dispatchOnce, pruneExpired } from "../src/events/dispatcher.ts";
import {
  newEvent,
  systemActor,
  transactWithEvents,
} from "../src/events/log.ts";
import { unknownCursor } from "../src/http/pagination.ts";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { runAdminCommand } from "./admin-run.ts";
import { type Credentials, dispatcherFor, send } from "./client.ts";
import {
  addAgentCreatedBy,
  addUser,
  adminId,
  agentToken,
  createProject,
  type OAuthToken,
  oauthToken,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { postMcp, toolCall } from "./mcp-client.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import { startReceiver } from "./receiver.ts";
import {
  commentOn,
  lastSeq,
  newTask,
  person,
  refused,
} from "./task-fixtures.ts";

test("pruning expires task and saved view answers and keeps recent replays", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const team = await createProject(workspace, admin, "ENG");
  const create = (key: string, resource: "tasks" | "views") =>
    send(app, "POST", `/api/v1/${resource}`, {
      as: admin,
      headers: { "Idempotency-Key": key },
      body:
        resource === "tasks"
          ? { teamId: team.id, title: key }
          : { teamId: team.id, name: key, shared: false },
    });
  expect((await create("old-task", "tasks")).status).toBe(201);
  expect((await create("old-view", "views")).status).toBe(201);
  const recent = await create("recent", "tasks");
  expect(recent.status).toBe(201);
  expect(
    (
      await pool.query(`update idempotency_key set created_at = now() -
    case when key='recent' then interval '23 hours' else interval '24 hours' end`)
    ).rowCount,
  ).toBe(3);
  await pruneExpired(database(pool));
  expect((await pool.query("select key from idempotency_key")).rows).toEqual([
    { key: "recent" },
  ]);
  const replay = await create("recent", "tasks");
  expect(replay.headers.get("idempotency-replayed")).toBe("true");
  expect(replay.body).toEqual(recent.body);
});

async function appendPings(workspace: Workspace, count: number) {
  const db = database(workspace.pool);
  const system = await systemActor(db);
  return transactWithEvents(db, async () => ({
    result: undefined,
    events: Array.from({ length: count }, () => {
      const id = randomUUID();
      return newEvent(
        "webhook.ping",
        system,
        { type: "webhook", id },
        {
          object: { id },
        },
      );
    }),
  }));
}

async function pull(workspace: Workspace, query: string) {
  const sent = await send(workspace.app, "GET", `/api/v1/events?${query}`, {
    as: workspace.admin,
  });
  expect(sent.status).toBe(200);
  return EventsPage.parse(sent.body);
}

describe("event log ordering", () => {
  test("16 concurrent writers and a polling GET /events reader: every seq arrives once, gapless and in order", async () => {
    const workspace = await setUpWorkspace();
    const before = (await pull(workspace, "after=0&limit=500")).lastSeq;
    const writers = 16;
    const perWriter = 150;
    let writing = true;
    const seen: number[] = [];
    const reader = (async () => {
      let cursor = before;
      for (;;) {
        const finished = !writing;
        const page = await pull(workspace, `after=${cursor}&limit=500`);
        seen.push(...page.data.map((event) => event.seq));
        cursor = page.lastSeq;
        if (finished && page.data.length === 0) return;
      }
    })();
    await Promise.all(
      Array.from({ length: writers }, async () => {
        for (let i = 0; i < perWriter; i++) await appendPings(workspace, 1);
      }),
    );
    writing = false;
    await reader;
    const expected = Array.from(
      { length: writers * perWriter },
      (_, index) => before + index + 1,
    );
    expect(seen).toEqual(expected);
  }, 120_000);

  test("a rolled-back write leaves no gap", async () => {
    const workspace = await setUpWorkspace();
    const db = database(workspace.pool);
    const system = await systemActor(db);
    const { seqs: first } = await appendPings(workspace, 1);
    let appendedInsideRolledBack: number[] = [];
    await expect(
      db.transaction(async (outer) => {
        const id = randomUUID();
        const { seqs } = await transactWithEvents(outer, async () => ({
          result: undefined,
          events: [
            newEvent(
              "webhook.ping",
              system,
              { type: "webhook", id },
              {
                object: { id },
              },
            ),
          ],
        }));
        appendedInsideRolledBack = seqs;
        throw new Error("roll the whole write back");
      }),
    ).rejects.toThrow("roll the whole write back");
    expect(appendedInsideRolledBack).toEqual([(first[0] ?? 0) + 1]);
    const { seqs: next } = await appendPings(workspace, 1);
    expect(next).toEqual([(first[0] ?? 0) + 1]);
  });
});

describe("GET /events", () => {
  test("setup, invite acceptance, and deactivation append actor events", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    await send(workspace.app, "PATCH", `/api/v1/users/${mia.id}`, {
      as: workspace.admin,
      body: { deactivated: true },
    });
    const page = await pull(workspace, "after=0&types=actor.*");
    expect(page.data.map((event) => [event.type, event.subject.id])).toEqual([
      ["actor.created", expect.any(String)],
      ["actor.created", mia.id],
      ["actor.updated", mia.id],
      ["actor.deactivated", mia.id],
    ]);
    const [rootCreated] = page.data;
    expect(rootCreated?.actor.kind).toBe("system");
    const updated = page.data[2];
    expect(updated?.type === "actor.updated" && updated.data.previous).toEqual({
      deactivatedAt: null,
    });
  });

  test("a member sees only events about themselves", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    await addUser(workspace, "noah");
    const sent = await send(workspace.app, "GET", "/api/v1/events", {
      as: mia.credentials,
    });
    const page = EventsPage.parse(sent.body);
    expect(page.data.map((event) => event.subject.id)).toEqual([mia.id]);
    expect(page.lastSeq).toBe((await pull(workspace, "after=0")).lastSeq);
  });

  test("an owner's admin scope opens events about other people but leaves out unjoined private teams", async () => {
    const workspace = await setUpWorkspace();
    const { app, admin } = workspace;
    const mia = await addUser(workspace, "mia", "member", "mia@example.test");
    const ops = await createProject(workspace, mia.credentials, "OPS");
    const own = await createProject(workspace, admin, "OWN");
    const read = async (as: Credentials, headers = {}) => {
      const sent = await send(app, "GET", "/api/v1/events?limit=500", {
        as,
        headers,
      });
      expect(sent.status).toBe(200);
      return sent.text;
    };
    const limited = await personalToken(workspace, admin, ["read"]);
    for (const headers of [{}, { "Resolay-Client": "mcp" }]) {
      const seen = await read(limited, headers);
      expect(seen).toContain(own.id);
      expect(seen).not.toContain(ops.id);
      expect(seen).not.toContain("mia@example.test");
    }
    const full = await personalToken(workspace, admin, ["read", "admin"]);
    for (const as of [full, admin]) {
      const seen = await read(as);
      expect(seen).not.toContain(ops.id);
      expect(seen).toContain("mia@example.test");
    }
  });

  test("types filter by exact name and by glob", async () => {
    const workspace = await setUpWorkspace();
    await appendPings(workspace, 2);
    expect((await pull(workspace, "types=webhook.*")).data).toHaveLength(2);
    expect((await pull(workspace, "types=actor.created")).data).toHaveLength(1);
    expect((await pull(workspace, "types=webhook.disabled")).data).toHaveLength(
      0,
    );
    const invalid = await send(
      workspace.app,
      "GET",
      "/api/v1/events?types=bad type",
      {
        as: workspace.admin,
      },
    );
    expect(invalid.status).toBe(400);
  });

  test("a full page sets lastSeq to its last event, and a short page to the head", async () => {
    const workspace = await setUpWorkspace();
    const { seqs } = await appendPings(workspace, 5);
    const first = await pull(workspace, "after=0&limit=2");
    expect(first.data.map((event) => event.seq)).toEqual([1, 2]);
    expect(first.lastSeq).toBe(2);
    const filtered = await pull(workspace, "after=0&types=actor.*");
    expect(filtered.data).toHaveLength(1);
    expect(filtered.lastSeq).toBe(seqs.at(-1));
  });

  test("a full page decodes each event once", async () => {
    const workspace = await setUpWorkspace();
    const after = await lastSeq(workspace);
    await appendPings(workspace, 100);

    using decode = vi.spyOn(Event, "parse");
    const page = await pull(workspace, `after=${after}&limit=100`);
    expect(page.data).toHaveLength(100);
    expect(decode).toHaveBeenCalledTimes(100);
  });

  test("asking for pruned events answers 410 with the oldest kept seq", async () => {
    const workspace = await setUpWorkspace();
    const {
      seqs: [, lastPruned, oldestKept],
    } = await appendPings(workspace, 3);
    await workspace.pool.query("DELETE FROM event WHERE seq <= $1", [
      lastPruned,
    ]);
    const sent = await send(workspace.app, "GET", "/api/v1/events?after=0", {
      as: workspace.admin,
    });
    expect(sent.status).toBe(410);
    expect(sent.body).toMatchObject({
      type: "urn:resolay:problem:events-pruned",
      oldestSeq: oldestKept,
    });
    expect(
      (await pull(workspace, `after=${lastPruned}`)).data.map(
        (event) => event.seq,
      ),
    ).toEqual([oldestKept]);
  });

  test("a token needs the read scope", async () => {
    const workspace = await setUpWorkspace();
    const token = await personalToken(workspace, workspace.admin, ["admin"]);
    const sent = await send(workspace.app, "GET", "/api/v1/events", {
      as: token,
    });
    expect(sent.status).toBe(403);
  });
});

async function connectedTeam() {
  const workspace = await setUpWorkspace();
  const project = await createProject(workspace, workspace.admin, "ENG");
  const mia = await person(workspace, "mia");
  await setMember(workspace, "ENG", mia.id);
  const grant = await oauthToken(workspace, mia.id, {
    clientName: "Release helper",
  });
  return { workspace, project, mia, grant };
}

async function callTool(
  { app }: Workspace,
  as: Credentials,
  name: string,
  args: Record<string, unknown>,
) {
  const response = await postMcp(app, "/mcp", as, toolCall(name, args));
  const { result } = (await response.json()) as {
    result: { isError?: boolean; content: unknown; structuredContent: unknown };
  };
  expect(result.isError, JSON.stringify(result)).toBeFalsy();
  return result;
}

function taskOf({ structuredContent }: { structuredContent: unknown }) {
  return TaskWriteResult.parse(structuredContent).task;
}

async function storedConnections({ pool }: Workspace, after: number) {
  const { rows } = await pool.query<{ type: string; connection: unknown }>(
    "SELECT event.type, connection FROM event LEFT JOIN connection_event ON event_id = id WHERE event.seq > $1 ORDER BY event.seq",
    [after],
  );
  return rows;
}

function connectionOf(
  { grantId, agentId, clientId, clientName }: OAuthToken,
  approvedBy: string,
) {
  return {
    grantId,
    approvedBy,
    ...(agentId && { agentId }),
    clientId,
    clientName,
  };
}

describe("the app connection stored with an event", () => {
  test("every write with a person's grant stores its connection and a copy of the event: a task created with an assignee and changed over /mcp, a comment, a change of Project, and an idempotent request, whose replay under another grant stores nothing", async () => {
    const { workspace, project, mia, grant } = await connectedTeam();
    const outcome = result(
      await outcomes(workspace, workspace.admin).create({
        name: "Delivery",
        leadTeamId: project.id,
      }),
      201,
    );
    const start = await lastSeq(workspace);
    const task = taskOf(
      await callTool(workspace, grant, "save_task", {
        projectId: project.id,
        title: "Parse",
        assigneeId: await adminId(workspace),
      }),
    );
    await callTool(workspace, grant, "save_task", {
      id: task.id,
      title: "Parse the file",
    });
    await callTool(workspace, grant, "save_comment", {
      taskId: task.id,
      body: "Done",
    });
    await callTool(workspace, grant, "save_task", {
      id: task.id,
      outcomeId: outcome.id,
    });
    const createOnce = (as: Credentials) =>
      send(workspace.app, "POST", "/api/v1/tasks", {
        as,
        mcpEndpoint: "/mcp",
        headers: { "Idempotency-Key": "once" },
        body: { projectId: project.id, title: "Once" },
      });
    const first = await createOnce(grant);
    expect(first.status).toBe(201);
    const replay = await createOnce(await oauthToken(workspace, mia.id));
    expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
    expect(replay.body).toEqual(first.body);
    const connection = connectionOf(grant, mia.id);
    expect(await storedConnections(workspace, start)).toEqual([
      { type: "task.created", connection },
      { type: "task.assigned", connection },
      { type: "task.updated", connection },
      { type: "comment.created", connection },
      { type: "task.updated", connection },
      { type: "task.created", connection },
    ]);
    const envelopes = async (table: string, id: string) =>
      (
        await workspace.pool.query(
          `SELECT seq, ${id} AS id, type, occurred_at::text, actor_id, actor_kind, subject_type, subject_id, task_id FROM ${table} WHERE seq > $1 ORDER BY seq`,
          [start],
        )
      ).rows;
    expect(await envelopes("connection_event", "event_id")).toEqual(
      await envelopes("event", "id"),
    );
  });

  test("requests at the same time, two of them with grants of one person and one with a grant that person approved for an agent, each store and list their own connection, and the agent is the actor of what its grant writes", async () => {
    const { workspace, project, mia, grant } = await connectedTeam();
    const noa = await person(workspace, "noa");
    await setMember(workspace, "ENG", noa.id);
    const coder = await addAgentCreatedBy(workspace, mia, "coder");
    await setMember(workspace, "ENG", coder.id);
    const second = await oauthToken(workspace, mia.id);
    const other = await oauthToken(workspace, noa.id);
    const asAgent = await oauthToken(workspace, mia.id, { agentId: coder.id });
    const start = await lastSeq(workspace);
    const senders = [
      { as: grant, actor: mia.id, connection: connectionOf(grant, mia.id) },
      { as: second, actor: mia.id, connection: connectionOf(second, mia.id) },
      { as: other, actor: noa.id, connection: connectionOf(other, noa.id) },
      {
        as: asAgent,
        actor: coder.id,
        connection: connectionOf(asAgent, mia.id),
      },
      {
        as: workspace.admin,
        actor: await adminId(workspace),
        connection: null,
      },
    ].flatMap((sender) => [sender, sender]);
    const answers = await Promise.all(
      senders.map(({ as }, index) =>
        send(workspace.app, "POST", "/api/v1/tasks", {
          as,
          mcpEndpoint: "/mcp",
          body: { projectId: project.id, title: `Task ${index}` },
        }),
      ),
    );
    expect(answers.map(({ status }) => status)).toEqual(senders.map(() => 201));
    const { rows } = await workspace.pool.query(
      "SELECT data->'object'->>'title' AS title, event.actor_id AS actor, connection FROM event LEFT JOIN connection_event ON event_id = id WHERE event.seq > $1 ORDER BY title",
      [start],
    );
    expect(rows).toEqual(
      senders.map(({ actor, connection }, index) => ({
        title: `Task ${index}`,
        actor,
        connection,
      })),
    );
    const listed = await send(
      workspace.app,
      "GET",
      "/api/v1/connection-events",
      { as: workspace.admin },
    );
    expect(
      page(ConnectionEvent)
        .parse(listed.body)
        .data.map(({ connection }) => [connection.grantId, connection.agentId])
        .sort(),
    ).toEqual(
      [grant, second, other, asAgent]
        .flatMap(({ grantId, agentId }) => [
          [grantId, agentId],
          [grantId, agentId],
        ])
        .sort(),
    );
  });

  test("a write without a grant stores no connection, also after one with a grant: the server CLI, the worker, a session, a personal key and an agent", async () => {
    const { workspace, project, mia, grant } = await connectedTeam();
    const coder = await addAgentCreatedBy(workspace, mia, "coder");
    await setMember(workspace, "ENG", coder.id);
    const receiver = await startReceiver();
    receiver.respondWith([{ status: 410 }]);
    await send(workspace.app, "POST", "/api/v1/webhooks", {
      as: workspace.admin,
      body: {
        resource: "team",
        teamId: project.id,
        url: receiver.url,
        filter: { types: ["task.created"] },
      },
    });
    const start = await lastSeq(workspace);
    const save = (as: Credentials) =>
      callTool(workspace, as, "save_task", {
        projectId: project.id,
        title: "Parse",
      });
    await save(grant);
    await runAdminCommand(workspace.url, [
      "create",
      "--email",
      "ops@example.com",
      "--handle",
      "ops",
    ]);
    await dispatchOnce(dispatcherFor(workspace));
    await newTask(workspace, mia.credentials, {
      projectId: project.id,
      title: "Parse",
    });
    await save(
      await personalToken(workspace, mia.credentials, ["read", "tasks:write"]),
    );
    await save(await agentToken(workspace, coder));
    expect(await storedConnections(workspace, start)).toEqual([
      { type: "task.created", connection: connectionOf(grant, mia.id) },
      { type: "actor.created", connection: null },
      { type: "webhook.disabled", connection: null },
      { type: "task.created", connection: null },
      { type: "task.created", connection: null },
      { type: "task.created", connection: null },
    ]);
  });
});

describe("GET /connection-events", () => {
  test("an admin pages through the events of one task, newest first, after the events themselves are deleted, and still reads the approver and the app after the connection expires and after its app is deleted while the person's other connection stays live, and a cursor whose record is too old or gone is refused", async () => {
    const { workspace, project, mia, grant } = await connectedTeam();
    await oauthToken(workspace, mia.id);
    const create = async (title: string) =>
      taskOf(
        await callTool(workspace, grant, "save_task", {
          projectId: project.id,
          title,
        }),
      );
    const task = await create("Parse");
    await create("Another task");
    await callTool(workspace, grant, "save_comment", {
      taskId: task.id,
      body: "Done",
    });
    await commentOn(workspace, mia.credentials, task.id, "By hand");
    const { rows } = await workspace.pool.query<{ id: string; at: Date }>(
      "SELECT id, occurred_at AS at FROM event WHERE type = 'comment.created' ORDER BY seq",
    );
    await workspace.pool.query("DELETE FROM event");
    const read = (query: string) =>
      send(workspace.app, "GET", `/api/v1/connection-events?${query}`, {
        as: workspace.admin,
      });
    const list = async (query: string) => {
      const sent = await read(query);
      expect(sent.status, sent.text).toBe(200);
      return page(ConnectionEvent).parse(sent.body);
    };
    const newest = await list(`taskId=${task.id}&limit=1`);
    expect(newest).toMatchObject({
      data: [
        {
          id: rows[0]?.id,
          type: "comment.created",
          occurredAt: rows[0]?.at.toISOString(),
          actor: { id: mia.id, kind: "human" },
          subject: { type: "comment" },
          taskId: task.id,
          connection: {
            ...connectionOf(grant, mia.id),
            agentId: null,
            active: true,
          },
        },
      ],
      nextCursor: expect.any(String),
    });
    const next = `taskId=${task.id}&limit=1&cursor=${newest.nextCursor}`;
    expect(await list(next)).toMatchObject({
      data: [{ type: "task.created" }],
      nextCursor: null,
    });

    const ended = {
      ...connectionOf(grant, mia.id),
      agentId: null,
      active: false,
    };
    for (const end of [
      `UPDATE oauth_refresh_token SET expires_at = now() WHERE grant_id = '${grant.grantId}'`,
      `DELETE FROM oauth_client WHERE id = '${grant.clientId}'`,
    ]) {
      await workspace.pool.query(end);
      expect((await list("")).data.map(({ connection }) => connection)).toEqual(
        [ended, ended, ended],
      );
    }
    for (const end of [
      "UPDATE connection_event SET occurred_at = now() - interval '2160 hours 1 minute' WHERE event_id = $1",
      "DELETE FROM connection_event WHERE event_id = $1",
    ]) {
      await workspace.pool.query(end, [newest.data[0]?.id]);
      expect(refused(await read(next), "validation").errors).toEqual([
        unknownCursor,
      ]);
    }
  });

  test("workspace owners and admins list only connection events of tasks they can read", async () => {
    const { workspace, project, mia, grant } = await connectedTeam();
    const ada = await adminWhoIsNotAnOwner(workspace, "ada");
    await setMember(workspace, "ENG", ada.id);
    const ops = await createProject(workspace, mia.credentials, "OPS");
    const save = async (projectId: string, title: string) =>
      taskOf(
        await callTool(workspace, grant, "save_task", { projectId, title }),
      );
    const readable = await save(project.id, "Parse");
    const hidden = await save(ops.id, "Rotate the keys");
    const labelled = await send(workspace.app, "POST", "/api/v1/labels", {
      as: grant,
      mcpEndpoint: "/mcp",
      body: { name: "urgent", color: "#2f80ed", projectId: ops.id },
    });
    expect(labelled.status, labelled.text).toBe(201);
    const read = (as: Credentials, query = "") =>
      send(workspace.app, "GET", `/api/v1/connection-events?${query}`, { as });
    const list = async (as: Credentials, query = "") => {
      const sent = await read(as, query);
      expect(sent.status, sent.text).toBe(200);
      return page(ConnectionEvent).parse(sent.body);
    };
    const tasksOf = ({ data }: Awaited<ReturnType<typeof list>>) =>
      data.map(({ type, taskId }) => [type, taskId]);
    expect(tasksOf(await list(workspace.admin))).toEqual([
      ["task.created", readable.id],
    ]);
    expect(tasksOf(await list(ada.credentials))).toEqual([
      ["task.created", readable.id],
    ]);
    expect(tasksOf(await list(ada.credentials, `taskId=${hidden.id}`))).toEqual(
      [],
    );
    await setMember(
      workspace,
      "OPS",
      await adminId(workspace),
      "member",
      mia.credentials,
    );
    expect(tasksOf(await list(workspace.admin))).toEqual([
      ["task.created", hidden.id],
      ["task.created", readable.id],
    ]);
    const { nextCursor } = await list(workspace.admin, "limit=1");
    expect(
      tasksOf(await list(workspace.admin, `cursor=${nextCursor}`)),
    ).toEqual([["task.created", readable.id]]);
    expect(
      refused(await read(ada.credentials, `cursor=${nextCursor}`), "validation")
        .errors,
    ).toEqual([unknownCursor]);
    await workspace.pool.query(
      "UPDATE project SET deleted_at = now(), deletion_deadline = now() + interval '30 days' WHERE id = $1",
      [project.id],
    );
    expect(
      tasksOf(await list(ada.credentials, `taskId=${readable.id}`)),
    ).toEqual([]);
    await workspace.pool.query(
      "UPDATE project SET deleted_at = NULL, deletion_deadline = NULL WHERE id = $1",
      [project.id],
    );
    expect(
      tasksOf(await list(ada.credentials, `taskId=${readable.id}`)),
    ).toEqual([["task.created", readable.id]]);
  });

  test.each([
    {
      setting: { eventRetentionDays: 365 },
      ages: ["2160 hours 1 minute", "89 days"],
      records: ["Recent"],
      events: ["Old", "Recent"],
    },
    {
      setting: { auditRetentionDays: 30 },
      ages: ["721 hours", "0 hours"],
      records: ["Recent"],
      events: ["Old", "Recent"],
    },
    {
      setting: { eventRetentionDays: 1 },
      ages: ["721 hours", "0 hours"],
      records: ["Old", "Recent"],
      events: ["Recent"],
    },
  ])(
    "with the setting $setting and the other retention at 90 days, of an old and a recent change from $ages ago $records are listed before and after pruning, which keeps the events $events",
    async ({ setting, ages, records, events }) => {
      const { workspace, project, grant } = await connectedTeam();
      const { app, admin, pool } = workspace;
      const start = await lastSeq(workspace);
      for (const title of ["Old", "Recent"]) {
        const args = { projectId: project.id, title };
        await callTool(workspace, grant, "save_task", args);
      }
      const { rows } = await pool.query<{ id: string }>(
        "SELECT id FROM event WHERE seq > $1 ORDER BY seq",
        [start],
      );
      const titleOf = ({ id }: { id: string }) =>
        ["Old", "Recent"][rows.findIndex((row) => row.id === id)];
      for (const table of ["event", "connection_event"]) {
        await pool.query(
          `UPDATE ${table} SET occurred_at = now() - ($2::interval[])[greatest(seq - $1, 1)::int]`,
          [start, ages],
        );
      }
      await send(app, "PATCH", "/api/v1/workspace", {
        as: admin,
        body: setting,
      });
      const listed = async () => {
        const { body } = await send(app, "GET", "/api/v1/connection-events", {
          as: admin,
        });
        const { data } = page(ConnectionEvent).parse(body);
        return data.map(titleOf).reverse();
      };
      const kept = async (table: string, id: string) =>
        (
          await pool.query<{ id: string }>(
            `SELECT ${id} AS id FROM ${table} WHERE seq > $1 ORDER BY seq`,
            [start],
          )
        ).rows.map(titleOf);
      expect(await listed()).toEqual(records);
      expect(await kept("connection_event", "event_id")).toEqual([
        "Old",
        "Recent",
      ]);
      await pruneExpired(database(pool));
      expect(await listed()).toEqual(records);
      expect(await kept("connection_event", "event_id")).toEqual(records);
      expect(await kept("event", "id")).toEqual(events);
    },
  );

  test("the connection stays out of the tool answer, the events, the webhook, the task's history and the notification", async () => {
    const { workspace, project, grant } = await connectedTeam();
    const { app, admin } = workspace;
    const receiver = await startReceiver();
    await send(app, "POST", "/api/v1/webhooks", {
      as: admin,
      body: {
        resource: "team",
        teamId: project.id,
        url: receiver.url,
        filter: { types: ["task.created"] },
      },
    });
    const answer = await callTool(workspace, grant, "save_task", {
      projectId: project.id,
      title: "Parse",
      assigneeId: await adminId(workspace),
    });
    const task = taskOf(answer);
    await dispatchOnce(dispatcherFor(workspace));
    const [delivery] = await receiver.waitFor(1);
    const read = async (path: string) =>
      (await send(app, "GET", `/api/v1/${path}`, { as: admin })).text;
    const shown = [
      JSON.stringify(answer),
      delivery?.body.toString(),
      await read("events?types=task.created"),
      await read(`tasks/${task.id}/timeline`),
      await read("notifications"),
    ];
    for (const text of shown) {
      expect(text).toContain(task.id);
      expect(text).not.toContain(grant.grantId);
      expect(text).not.toContain(grant.clientId);
      expect(text).not.toContain(grant.clientName);
    }
  });
});
