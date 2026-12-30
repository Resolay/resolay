import { randomBytes } from "node:crypto";
import {
  type ContextBundle,
  contextCapBytes,
  Event,
  WebhookDelivery,
} from "@resolay/schema";
import type pg from "pg";
import { expect, test } from "vitest";
import {
  dispatchOnce,
  fanOut,
  pruneExpired,
  sendDue,
} from "../src/events/dispatcher.ts";
import { appFor, dispatcherFor, send } from "./client.ts";
import { createTestPool } from "./database.ts";
import {
  addAgent,
  addUser,
  agentToken,
  createProject,
  joinAsOwner,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { addOlderWebhook } from "./older-webhooks.ts";
import { startReceiver } from "./receiver.ts";
import {
  eventsAfter,
  lastSeq,
  newTask,
  patchTask,
  person,
  readTask,
  statusIdOf,
  written,
} from "./task-fixtures.ts";

async function subscribe(
  workspace: Workspace,
  url: string,
  types: string[],
): Promise<string> {
  const { id } = await addOlderWebhook(workspace, workspace.admin, {
    url,
    filter: { types },
  });
  return id;
}

async function workspaceOnPersistentConnections(): Promise<Workspace> {
  const workspace = await setUpWorkspace();
  const pool = createTestPool(workspace.url, { idleTimeoutMillis: 0 });
  await pool.query(
    "ALTER TABLE event SET (autovacuum_enabled = off, toast.autovacuum_enabled = off)",
  );
  return { ...workspace, pool, app: appFor({ pool }) };
}

async function flushedEventToastBlocks(pool: pg.Pool): Promise<number> {
  const idle = await Promise.all(
    Array.from({ length: pool.idleCount }, () => pool.connect()),
  );
  try {
    await Promise.all(
      idle.map((client) => client.query("SELECT pg_stat_force_next_flush()")),
    );
  } finally {
    for (const client of idle) client.release();
  }
  const { rows } = await pool.query<{ blocks: string }>(
    "SELECT toast_blks_read + toast_blks_hit AS blocks FROM pg_statio_user_tables WHERE relname = 'event'",
  );
  return Number(rows[0]?.blocks);
}

async function eventToastBlocksReadBy(
  pool: pg.Pool,
  work: () => Promise<unknown>,
): Promise<number> {
  const before = await flushedEventToastBlocks(pool);
  await work();
  return (await flushedEventToastBlocks(pool)) - before;
}

test("stored task events and webhook bodies omit waiting times for tasks that wait", async () => {
  const workspace = await setUpWorkspace();
  const { admin, pool } = workspace;
  const project = await createProject(workspace, admin, "ENG");
  const reader = await person(workspace, "reader");
  const agent = await addAgent(workspace, "printer");
  await setMember(workspace, project.key, reader.id);
  await setMember(workspace, project.key, agent.id);
  const receiver = await startReceiver();
  const types = [
    "task.created",
    "task.assigned",
    "task.delegated",
    "task.updated",
  ];
  await subscribe(workspace, receiver.url, types);
  const task = await newTask(workspace, admin, {
    projectId: project.id,
    title: "Review the proof",
    statusId: await statusIdOf(workspace, project.key, "unstarted"),
    assigneeId: reader.id,
    delegateId: agent.id,
  });
  const waiting = () => readTask(workspace, admin, task.id);
  expect(await waiting()).toMatchObject({
    isWaiting: true,
    waitingSince: task.createdAt,
  });
  written(
    await patchTask(workspace, admin, task.id, {
      title: "Review the front cover",
    }),
  );
  expect(await waiting()).toMatchObject({
    isWaiting: true,
    waitingSince: task.createdAt,
  });
  const returned = written(
    await patchTask(workspace, await agentToken(workspace, agent), task.id, {
      delegateId: null,
      handoffNote: "Which color?",
    }),
  );
  expect(await waiting()).toMatchObject({
    holderId: reader.id,
    isWaiting: true,
    waitingSince: returned.change?.change.createdAt,
  });

  const { rows } = await pool.query<{
    seq: string;
    type: string;
    data: unknown;
  }>(
    "SELECT seq, type, data FROM event WHERE task_id = $1 AND type = ANY($2) ORDER BY seq",
    [task.id, types],
  );
  expect(rows.map(({ type }) => type)).toEqual([
    "task.created",
    "task.assigned",
    "task.delegated",
    "task.updated",
    "task.updated",
    "task.delegated",
  ]);
  await dispatchOnce(dispatcherFor(workspace));
  const deliveries = (await receiver.waitFor(rows.length)).map(({ body }) =>
    JSON.parse(body),
  );
  expect(deliveries.map(({ seq }) => seq).sort((a, b) => a - b)).toEqual(
    rows.map(({ seq }) => Number(seq)),
  );
  for (const { data } of [...rows, ...deliveries])
    expect
      .soft(JSON.stringify(data))
      .not.toMatch(/"(waitingSince|isWaiting|statusSince|holderSince)"\s*:/);
});

test("a fan-out pass over many subscriptions reads none of an event's context bundle, and sending the event to all of them reads the bundle once", {
  timeout: 60_000,
}, async () => {
  const subscriptions = 50;
  const workspace = await workspaceOnPersistentConnections();
  const { pool } = workspace;
  const alice = await person(workspace, "alice");
  const project = await createProject(workspace, alice.credentials, "ENG");
  const coder = await addAgent(workspace, "coder");
  await joinAsOwner(workspace, "ENG");
  await setMember(workspace, "ENG", coder.id);
  const description = randomBytes(75_000).toString("base64");
  const task = await newTask(workspace, alice.credentials, {
    projectId: project.id,
    title: "Large",
    description,
    assigneeId: alice.id,
  });
  const receiver = await startReceiver();
  for (let i = 0; i < subscriptions; i++) {
    await subscribe(workspace, receiver.url, ["task.delegated"]);
  }
  const deps = dispatcherFor({ pool });
  await dispatchOnce(deps);
  const from = await lastSeq(workspace);
  written(
    await patchTask(workspace, alice.credentials, task.id, {
      delegateId: coder.id,
      handoffNote: "Over to you.",
    }),
  );
  const [delegated] = await eventsAfter(workspace, from, "task.delegated");
  const readOnce = await eventToastBlocksReadBy(pool, () =>
    pool.query("SELECT data FROM event WHERE seq = $1", [delegated?.seq]),
  );
  expect(readOnce).toBeGreaterThan(0);

  const fanOutReads = await eventToastBlocksReadBy(pool, async () => {
    expect(await fanOut(deps.db)).toMatchObject({ queued: subscriptions });
  });
  const sendReads = await eventToastBlocksReadBy(pool, async () => {
    expect(await sendDue(deps)).toBe(subscriptions);
  });

  expect({ fanOutReads, sendReads }).toEqual({
    fanOutReads: 0,
    sendReads: readOnce,
  });
  const received = await receiver.waitFor(subscriptions);
  expect(
    received.map((delivery) => {
      const event = Event.parse(JSON.parse(delivery.body));
      return event.type === "task.delegated"
        ? event.data.context?.task.description
        : event.type;
    }),
  ).toEqual(Array.from({ length: subscriptions }, () => description));
});

test.each([
  { boundary: "with Team aliases", aliasesFit: true },
  { boundary: "before Team aliases", aliasesFit: false },
])(
  "event reads and webhook deliveries preserve a legacy context at the cap $boundary",
  async ({ aliasesFit }) => {
    const workspace = await setUpWorkspace();
    const { admin, app, pool } = workspace;
    const project = await createProject(workspace, admin, "ENG");
    const coder = await addAgent(workspace, "coder");
    await setMember(workspace, project.key, coder.id);
    const task = await newTask(workspace, admin, {
      projectId: project.id,
      title: "Context",
    });
    await newTask(workspace, admin, {
      projectId: project.id,
      title: "Child task",
      parentId: task.id,
    });
    const receiver = await startReceiver();
    await subscribe(workspace, receiver.url, ["task.delegated"]);
    written(
      await patchTask(workspace, admin, task.id, {
        delegateId: coder.id,
        handoffNote: "Over to you.",
      }),
    );

    const {
      rows: [stored],
    } = await pool.query<{
      seq: number;
      data: { context: ContextBundle };
    }>(
      "SELECT seq, data FROM event WHERE task_id = $1 AND type = 'task.delegated'",
      [task.id],
    );
    if (!stored) throw new Error("No delegation event");
    const { context } = stored.data;
    const [child] = context.graph.children;
    if (!child || !("projectId" in child)) throw new Error("No child summary");
    const { outcomeId: taskOutcomeId, ...legacyTask } = context.task;
    const { outcomeId: childOutcomeId, ...legacyChild } = child;
    expect([taskOutcomeId, childOutcomeId]).toEqual([null, null]);

    const legacy = {
      ...context,
      task: { ...legacyTask, description: "" },
      graph: { ...context.graph, children: [legacyChild] },
    };
    const expected = aliasesFit
      ? {
          ...legacy,
          task: { ...legacy.task, teamId: project.id },
          graph: {
            ...legacy.graph,
            children: [{ ...legacyChild, teamId: project.id }],
          },
        }
      : legacy;
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    const description = "x".repeat(contextCapBytes - bytes(expected));
    legacy.task.description = description;
    expected.task.description = description;
    expect(bytes(expected)).toBe(contextCapBytes);
    await pool.query("UPDATE event SET data = $1 WHERE seq = $2", [
      JSON.stringify({ ...stored.data, context: legacy }),
      stored.seq,
    ]);

    const page = await send(
      app,
      "GET",
      `/api/v1/events?after=${stored.seq - 1}&types=task.delegated`,
      { as: admin },
    );
    expect(page.status).toBe(200);
    const {
      data: [pulled],
    } = page.body as { data: { data: { context: unknown } }[] };
    await dispatchOnce(dispatcherFor(workspace));
    const [delivery] = await receiver.waitFor(1);
    if (!delivery) throw new Error("No webhook delivery");
    const delivered = JSON.parse(delivery.body);

    for (const received of [pulled?.data.context, delivered.data.context]) {
      expect(bytes(received)).toBeLessThanOrEqual(contextCapBytes);
      expect(received).toEqual(expected);
    }
  },
  30_000,
);

test("a delivery whose event was pruned before it was sent ends dead with event-pruned, while the rest of its batch is sent", async () => {
  const workspace = await setUpWorkspace();
  const receiver = await startReceiver();
  const hook = await subscribe(workspace, receiver.url, ["actor.created"]);
  const from = await lastSeq(workspace);
  await addUser(workspace, "mia");
  await addUser(workspace, "noa");
  const [pruned, kept] = await eventsAfter(workspace, from, "actor.created");
  const deps = dispatcherFor(workspace);
  expect(await fanOut(deps.db)).toMatchObject({ queued: 2 });
  await workspace.pool.query(
    "UPDATE event SET occurred_at = now() - interval '91 days' WHERE seq <= $1",
    [pruned?.seq],
  );
  await pruneExpired(deps.db);

  expect(await sendDue(deps)).toBe(2);

  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/webhooks/${hook}/deliveries`,
    { as: workspace.admin },
  );
  expect(
    (sent.body as { data: unknown[] }).data.map((row) =>
      WebhookDelivery.parse(row),
    ),
  ).toMatchObject([
    { eventSeq: kept?.seq, state: "succeeded" },
    { eventSeq: pruned?.seq, state: "dead", lastError: "event-pruned" },
  ]);
  expect(
    (await receiver.waitFor(1)).map(
      (delivery) => Event.parse(JSON.parse(delivery.body)).seq,
    ),
  ).toEqual([kept?.seq]);
});

test("an old event between newer ones is kept with them, and all of their deliveries are sent", async () => {
  const workspace = await setUpWorkspace();
  const receiver = await startReceiver();
  await subscribe(workspace, receiver.url, ["actor.created"]);
  const from = await lastSeq(workspace);
  for (const name of ["mia", "noa", "zoe"]) await addUser(workspace, name);
  const created = async () =>
    (await eventsAfter(workspace, from, "actor.created")).map(({ seq }) => seq);
  const seqs = await created();
  const deps = dispatcherFor(workspace);
  expect(await fanOut(deps.db)).toMatchObject({ queued: 3 });
  await workspace.pool.query(
    "UPDATE event SET occurred_at = now() - interval '91 days' WHERE seq <= $1 OR seq = $2",
    [from, seqs[1]],
  );
  await pruneExpired(deps.db);

  expect(await created()).toEqual(seqs);
  const pulled = await send(workspace.app, "GET", "/api/v1/events?after=0", {
    as: workspace.admin,
  });
  expect(pulled.status).toBe(410);
  expect(pulled.body).toMatchObject({ oldestSeq: from + 1 });
  expect(await sendDue(deps)).toBe(3);
  expect(
    (await receiver.waitFor(3))
      .map((delivery) => Event.parse(JSON.parse(delivery.body)).seq)
      .sort((a, b) => a - b),
  ).toEqual(seqs);
});

test("when every event is old, pruning deletes all of them, and pulling from the start answers 410 without an oldest event", async () => {
  const workspace = await setUpWorkspace();
  await workspace.pool.query(
    "UPDATE event SET occurred_at = now() - interval '91 days'",
  );
  await pruneExpired(dispatcherFor(workspace).db);

  const { rows } = await workspace.pool.query("SELECT seq FROM event");
  expect(rows).toEqual([]);
  const pulled = await send(workspace.app, "GET", "/api/v1/events?after=0", {
    as: workspace.admin,
  });
  expect(pulled.status).toBe(410);
  expect(pulled.body).toMatchObject({ oldestSeq: null });
});
