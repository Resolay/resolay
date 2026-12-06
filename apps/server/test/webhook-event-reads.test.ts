import { randomBytes } from "node:crypto";
import { Event, WebhookDelivery } from "@resolay/schema";
import pg from "pg";
import { expect, onTestFinished, test } from "vitest";
import { database } from "../src/db/client.ts";
import {
  type DispatcherDependencies,
  dispatchOnce,
  fanOut,
  pruneExpired,
  sendDue,
} from "../src/events/dispatcher.ts";
import { appFor, loopbackAllowed, secretKey, send } from "./client.ts";
import {
  addAgent,
  addUser,
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { startReceiver } from "./receiver.ts";
import {
  eventsAfter,
  lastSeq,
  newTask,
  patchTask,
  person,
  written,
} from "./task-fixtures.ts";

function dispatcher(pool: pg.Pool): DispatcherDependencies {
  return {
    db: database(pool),
    secretKey,
    egressAllow: loopbackAllowed,
    random: () => 0.5,
  };
}

async function subscribe(
  workspace: Workspace,
  url: string,
  types: string[],
): Promise<string> {
  const sent = await send(workspace.app, "POST", "/api/v1/webhooks", {
    as: workspace.admin,
    body: { url, filter: { types } },
  });
  expect(sent.status).toBe(201);
  return (sent.body as { id: string }).id;
}

async function workspaceOnPersistentConnections(): Promise<Workspace> {
  const workspace = await setUpWorkspace();
  const pool = new pg.Pool({
    connectionString: workspace.url,
    idleTimeoutMillis: 0,
  });
  onTestFinished(() => pool.end());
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

test("a fan-out pass over many subscriptions reads none of an event's context bundle, and sending the event to all of them reads the bundle once", {
  timeout: 60_000,
}, async () => {
  const subscriptions = 50;
  const workspace = await workspaceOnPersistentConnections();
  const { pool } = workspace;
  const alice = await person(workspace, "alice");
  const project = await createProject(workspace, alice.credentials, "ENG");
  const coder = await addAgent(workspace, "coder");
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
  const deps = dispatcher(pool);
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
    expect(await fanOut(deps.db)).toBe(subscriptions);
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

test("a delivery whose event was pruned before it was sent ends dead with event-pruned, while the rest of its batch is sent", async () => {
  const workspace = await setUpWorkspace();
  const receiver = await startReceiver();
  const hook = await subscribe(workspace, receiver.url, ["actor.created"]);
  const from = await lastSeq(workspace);
  await addUser(workspace, "mia");
  await addUser(workspace, "noa");
  const [pruned, kept] = await eventsAfter(workspace, from, "actor.created");
  const deps = dispatcher(workspace.pool);
  expect(await fanOut(deps.db)).toBe(2);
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
