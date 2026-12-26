import { ChatIntegration } from "@resolay/schema";
import type pg from "pg";
import { describe, expect, test } from "vitest";
import {
  chatMaxAttempts,
  chatRetryDelaysSeconds,
  dispatchOnce,
  fanOut,
  maxAttempts,
  sendDue,
  startDispatcher,
  startDue,
} from "../src/events/dispatcher.ts";
import { seal } from "../src/secret-box.ts";
import { appFor, dispatcherFor, secretKey, send } from "./client.ts";
import { createTestPool } from "./database.ts";
import { databaseTime, expectRetryScheduled } from "./delivery-claims.ts";
import { addUser, setUpWorkspace, type Workspace } from "./fixtures.ts";
import {
  heldTransaction,
  holdQuery,
  raceOfThisTest,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { type Receiver, type Reply, startReceiver } from "./receiver.ts";
import { newTask, person, projectWithStatuses } from "./task-fixtures.ts";

const slowDown = (seconds?: number): Reply => ({
  status: 429,
  headers: seconds === undefined ? {} : { "retry-after": String(seconds) },
});
const broken: Reply = { status: 500 };
const longerThanAnyWait = 3600;

async function team() {
  const workspace = await setUpWorkspace();
  const { credentials: as } = await person(workspace, "ada");
  const { id: projectId } = await projectWithStatuses(workspace, as, "ENG");
  const request = async (
    method: string,
    path: string,
    status: number,
    body?: Record<string, unknown>,
  ) => {
    const sent = await send(workspace.app, method, path, {
      as,
      ...(body && { body }),
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(status);
    return sent.body;
  };
  return {
    workspace,
    channel: async (url: string) =>
      ChatIntegration.parse(
        await request("POST", "/api/v1/projects/ENG/chat-integrations", 201, {
          target: "slack",
          url,
          types: ["task.created"],
        }),
      ).id,
    move: (id: string, url: string) =>
      request("PATCH", `/api/v1/chat-integrations/${id}`, 200, { url }),
    create: (title: string) => newTask(workspace, as, { projectId, title }),
    ping: (id: string) =>
      request("POST", `/api/v1/chat-integrations/${id}/ping`, 202),
  };
}

async function letPass(workspace: Workspace, seconds: number): Promise<void> {
  for (const table of ["chat_delivery", "chat_ping"]) {
    await workspace.pool.query(
      `UPDATE ${table} SET next_attempt_at = next_attempt_at - make_interval(secs => $1)
       WHERE state = 'pending'`,
      [seconds],
    );
  }
}

async function messagesIn(workspace: Workspace, table: string) {
  const { rows } = await workspace.pool.query(
    `SELECT state, attempt, last_status, last_error FROM ${table}`,
  );
  return rows;
}

async function disabledReason(workspace: Workspace, table: string) {
  const { rows } = await workspace.pool.query(
    `SELECT disabled_reason FROM ${table}`,
  );
  return rows[0].disabled_reason;
}

function lines(receiver: Receiver): string[] {
  return receiver.received.map(
    ({ body }) =>
      /(?:Task \d+|connected)/.exec(JSON.parse(body).text)?.[0] ?? body,
  );
}

describe("a chat channel gets its messages in order", () => {
  test("a receiver of one message a second gets all messages in order, and the channel stays on", async () => {
    const { workspace, channel, create } = await team();
    let second = 0;
    let takesNextAt = 0;
    let turnedAway = 0;
    const accepted: string[] = [];
    const receiver = await startReceiver(undefined, ({ body }) => {
      if (second < takesNextAt) {
        turnedAway += 1;
        return slowDown(1);
      }
      takesNextAt = second + 1;
      accepted.push(/Task \d+/.exec(body)?.[0] ?? body);
      return { status: 200, body: "ok" };
    });
    await channel(receiver.url);
    const titles = Array.from({ length: 30 }, (_, index) => `Task ${index}`);
    for (const title of titles) await create(title);
    const deps = dispatcherFor(workspace);
    for (; second < titles.length; second += 1) {
      await dispatchOnce(deps);
      await letPass(workspace, 1);
    }
    expect(accepted).toEqual(titles);
    expect(turnedAway).toBeGreaterThanOrEqual(titles.length - 1);
    expect(await disabledReason(workspace, "chat_integration")).toBeNull();
    expect(await messagesIn(workspace, "chat_delivery")).toMatchObject(
      titles.map(() => ({ state: "succeeded", attempt: 1 })),
    );
  }, 30_000);

  test.each([
    { answer: slowDown(600), waits: 600 },
    { answer: broken, waits: chatRetryDelaysSeconds[0] },
  ])(
    "a $answer.status holds back later messages and test messages of that channel for $waits seconds, and no other channel",
    async ({ answer, waits }) => {
      const { workspace, channel, create, ping } = await team();
      const slow = await startReceiver();
      const other = await startReceiver();
      const id = await channel(slow.url);
      await channel(other.url);
      slow.respondWith([answer]);
      await create("Task 1");
      await create("Task 2");
      const deps = dispatcherFor(workspace);
      const before = await databaseTime(workspace);
      await fanOut(deps.db);
      expect(await sendDue(deps)).toBe(2);
      const after = await databaseTime(workspace);
      await workspace.pool.query(
        `UPDATE chat_delivery SET next_attempt_at = next_attempt_at + interval '1 hour'
         WHERE integration_id = $1 AND last_status IS NOT NULL`,
        [id],
      );
      await create("Task 3");
      await ping(id);
      await dispatchOnce(deps);
      expect(lines(slow)).toEqual(["Task 1"]);
      expect(lines(other)).toEqual(["Task 1", "Task 2", "Task 3"]);

      const { rows } = await workspace.pool.query(
        `SELECT next_attempt_at - interval '1 hour' BETWEEN
           $2::timestamptz + make_interval(secs => $4) AND
           $3::timestamptz + make_interval(secs => $4) AS scheduled
         FROM chat_delivery WHERE integration_id = $1 AND last_status IS NOT NULL`,
        [id, before, after, waits],
      );
      expect(rows).toEqual([{ scheduled: true }]);
      await letPass(workspace, 2 * longerThanAnyWait);
      await dispatchOnce(deps);
      expect(lines(slow).slice(1)).toEqual([
        "connected",
        "Task 1",
        "Task 2",
        "Task 3",
      ]);
    },
  );

  test("a pending test message goes alone, and the notifications wait for it, also when it is retried", async () => {
    const { workspace, channel, create, ping } = await team();
    const receiver = await startReceiver();
    const id = await channel(receiver.url);
    receiver.respondWith([broken]);
    await create("Task 1");
    await ping(id);
    const deps = dispatcherFor(workspace);
    await fanOut(deps.db);
    expect(await sendDue(deps)).toBe(1);
    await dispatchOnce(deps);
    expect(lines(receiver)).toEqual(["connected"]);
    await letPass(workspace, longerThanAnyWait);
    expect(await sendDue(deps)).toBe(1);
    expect(lines(receiver)).toEqual(["connected", "connected"]);
    await dispatchOnce(deps);
    expect(lines(receiver).slice(2)).toEqual(["Task 1"]);
  });

  test.each([
    { before: "a first attempt", earlier: [] },
    { before: "a retry after a 429", earlier: [slowDown(1)] },
    { before: "a retry after a 500", earlier: [broken] },
  ])(
    "while $before is in flight, another worker sends that channel nothing",
    async ({ earlier }) => {
      const { workspace, channel, create, ping } = await team();
      const receiver = await startReceiver();
      const id = await channel(receiver.url);
      await create("Task 1");
      await create("Task 2");
      const workers = [dispatcherFor(workspace), dispatcherFor(workspace)];
      await fanOut(dispatcherFor(workspace).db);
      receiver.respondWith(earlier);
      for (const _ of earlier) {
        await sendDue(dispatcherFor(workspace));
        await letPass(workspace, longerThanAnyWait);
      }
      const answer = Promise.withResolvers<void>();
      receiver.respondWith([
        { status: 204, beforeReplying: () => answer.promise },
      ]);
      const sending = workers.map((worker) => sendDue(worker));
      for (const work of sending) settledBeforeTeardown(work);
      try {
        expect(await Promise.race(sending)).toBe(0);
        await receiver.waitFor(earlier.length + 1);
        await ping(id);
        for (const worker of workers) expect(await sendDue(worker)).toBe(0);
        expect(receiver.received).toHaveLength(earlier.length + 1);
      } finally {
        answer.resolve();
      }
      expect((await Promise.all(sending)).toSorted()).toEqual([0, 1]);
      await dispatchOnce(dispatcherFor(workspace));
      expect(lines(receiver).slice(earlier.length)).toEqual([
        "Task 1",
        "connected",
        "Task 2",
      ]);
    },
  );

  test.each([
    { first: "a notification", table: "chat_delivery", sent: "Task 1" },
    { first: "a test message", table: "chat_ping", sent: "connected" },
  ])(
    "while one worker is claiming $first, another worker claims nothing for that channel",
    async ({ table, sent }) => {
      const { workspace, channel, create, ping } = await team();
      const receiver = await startReceiver();
      const id = await channel(receiver.url);
      await create("Task 1");
      await create("Task 2");
      await fanOut(dispatcherFor(workspace).db);
      if (table === "chat_ping") await ping(id);
      await workspace.pool.query(`
        CREATE TABLE claim_gate ();
        CREATE TABLE claim_once AS SELECT 1;
        CREATE FUNCTION wait_at_gate() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM FROM claim_once FOR UPDATE SKIP LOCKED;
          IF FOUND THEN
            LOCK TABLE claim_gate IN SHARE MODE;
          END IF;
          RETURN NULL;
        END $$;
        CREATE TRIGGER wait_at_gate BEFORE UPDATE ON ${table}
          FOR EACH STATEMENT EXECUTE FUNCTION wait_at_gate()`);
      const gate = await heldTransaction(workspace);
      await gate.query("LOCK TABLE claim_gate");
      const answer = Promise.withResolvers<void>();
      raceOfThisTest().barriers.push(answer.resolve);
      receiver.respondWith([
        { status: 204, beforeReplying: () => answer.promise },
      ]);
      const claim = () => {
        const claimed = startDue(
          dispatcherFor(workspace),
          new Map(),
          settledBeforeTeardown,
        );
        settledBeforeTeardown(claimed);
        return claimed;
      };
      const earlier = claim();
      await untilWaitingOnALock(workspace, {
        waiters: [earlier],
        blockedBy: gate.pid,
      });
      if (table === "chat_delivery") await ping(id);
      const later = claim();
      await Promise.race([
        receiver.waitFor(1),
        untilWaitingOnALock(workspace, {
          waiters: [earlier, later],
          atLeast: 2,
        }),
      ]);
      expect(receiver.requestsStarted).toBe(0);
      await gate.end("COMMIT");
      const claimed = await Promise.all([earlier, later]);
      expect(claimed.toSorted()).toEqual([0, 1]);
      await receiver.waitFor(1);
      expect(lines(receiver)).toEqual([sent]);
    },
  );

  test("a holder that stops inside its chat claim is ended so another dispatcher sends and the next pass recovers", async () => {
    const { workspace, channel, create } = await team();
    const receiver = await startReceiver();
    await channel(receiver.url);
    await create("Task 1");

    const frozenPool = createTestPool(workspace.url, { max: 1 });
    frozenPool.on("error", () => {});
    let firstClient: pg.PoolClient | undefined;
    const pids: number[] = [];
    const removed = Promise.withResolvers<pg.Client>();
    frozenPool.on("remove", (client) => removed.resolve(client));
    frozenPool.on("connect", (client) => {
      client.on("error", () => {});
      firstClient ??= client;
      pids.push((client as unknown as { processID: number }).processID);
    });

    const frozen = dispatcherFor({ pool: frozenPool });
    await fanOut(frozen.db);
    if (!firstClient) throw new Error("Expected connected client");
    const held = holdQuery(
      workspace,
      (sql) => sql.includes('UPDATE "chat_delivery"'),
      firstClient,
    );
    const frozenPass = sendDue(frozen);
    settledBeforeTeardown(frozenPass);
    await held.queried;

    const otherPool = createTestPool(workspace.url, { max: 4 });
    const stopOther = await startDispatcher(
      otherPool,
      dispatcherFor({ pool: otherPool }),
    );
    try {
      await untilWaitingOnALock(workspace, {
        waiters: [frozenPass],
        blockedBy: pids[0] ?? null,
      });
      await receiver.waitFor(1, 10_000);
      expect(lines(receiver)).toEqual(["Task 1"]);
    } finally {
      held.resume();
      await stopOther();
    }

    await expect(frozenPass).rejects.toThrow();
    expect(await removed.promise).toBe(firstClient);

    await create("Task 2");
    await dispatchOnce(frozen);
    expect(lines(receiver)).toEqual(["Task 1", "Task 2"]);
    expect(pids).toHaveLength(2);
    expect(pids[1]).not.toBe(pids[0]);
  }, 20_000);

  test("two running dispatchers under load deliver every message to each channel once and in order", async () => {
    const workspace = await setUpWorkspace();
    let clock = Date.now();
    const app = appFor(workspace, {
      now: () => {
        clock += 20_000;
        return new Date(clock);
      },
    });
    const { credentials: as } = await person(workspace, "ada");
    const eng = await projectWithStatuses(workspace, as, "ENG");
    const ops = await projectWithStatuses(workspace, as, "OPS");
    const taskCount = 12;
    const pingEvery = 3;
    const pingCount = taskCount / pingEvery;
    const expectedTotal = taskCount + pingCount;

    const watch = async (key: string) => {
      let active = 0;
      let maxActive = 0;
      const done = Promise.withResolvers<void>();
      const receiver: Receiver = await startReceiver(undefined, () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        return {
          status: 200,
          body: "ok",
          beforeReplying: async () => {
            await workspace.pool.query("SELECT 1");
            active -= 1;
            if (receiver.received.length >= expectedTotal && active === 0) {
              done.resolve();
            }
          },
        };
      });
      const created = await send(
        app,
        "POST",
        `/api/v1/projects/${key}/chat-integrations`,
        {
          as,
          body: {
            target: "slack",
            url: receiver.url,
            types: ["task.created"],
          },
        },
      );
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const { id } = ChatIntegration.parse(created.body);
      return {
        id,
        receiver,
        done: done.promise,
        get maxActive() {
          return maxActive;
        },
      };
    };

    const engFirst = await watch("ENG");
    const engSecond = await watch("ENG");
    const opsOnly = await watch("OPS");
    const channels = [engFirst, engSecond, opsOnly];

    const stops = await Promise.all(
      [0, 1].map(async () => {
        const pool = createTestPool(workspace.url, { max: 6 });
        return startDispatcher(pool, dispatcherFor({ pool }));
      }),
    );

    const ping = async (id: string) => {
      const res = await send(
        app,
        "POST",
        `/api/v1/chat-integrations/${id}/ping`,
        { as },
      );
      expect(res.status, JSON.stringify(res.body)).toBe(202);
    };

    try {
      for (let step = 1; step <= taskCount; step += 1) {
        await Promise.all([
          newTask(workspace, as, {
            projectId: eng.id,
            title: `ENG Task ${step}`,
          }),
          newTask(workspace, as, {
            projectId: ops.id,
            title: `OPS Task ${step}`,
          }),
          ...(step % pingEvery === 0
            ? channels.map((entry) => ping(entry.id))
            : []),
        ]);
      }
      await Promise.all(channels.map((entry) => entry.done));
    } finally {
      await Promise.all(stops.map((stop) => stop()));
    }

    for (const [entry, prefix] of [
      [engFirst, "ENG"],
      [engSecond, "ENG"],
      [opsOnly, "OPS"],
    ] as const) {
      expect(entry.maxActive).toBe(1);
      const texts = entry.receiver.received.map(
        ({ body }) =>
          /(?:(?:ENG|OPS) Task \d+|connected)/.exec(
            JSON.parse(body).text,
          )?.[0] ?? body,
      );
      expect(texts).toHaveLength(expectedTotal);
      expect(texts.filter((text) => text === "connected")).toHaveLength(
        pingCount,
      );
      expect(texts.filter((text) => text !== "connected")).toEqual(
        Array.from(
          { length: taskCount },
          (_, index) => `${prefix} Task ${index + 1}`,
        ),
      );
    }
    expect(await messagesIn(workspace, "chat_delivery")).toEqual(
      Array.from({ length: 3 * taskCount }, () => ({
        state: "succeeded",
        attempt: 1,
        last_status: 200,
        last_error: null,
      })),
    );
    expect(await messagesIn(workspace, "chat_ping")).toEqual(
      Array.from({ length: 3 * pingCount }, () => ({
        state: "succeeded",
        attempt: 1,
        last_status: 200,
        last_error: null,
      })),
    );
  }, 30_000);

  test.each([
    { table: "chat_delivery", answer: slowDown(1800) },
    { table: "chat_delivery", answer: broken },
    { table: "chat_ping", answer: slowDown(1800) },
    { table: "chat_ping", answer: broken },
  ])(
    "saving a new address ends the wait of a $table row after a $answer.status",
    async ({ table, answer }) => {
      const { workspace, channel, move, create, ping } = await team();
      const before = await startReceiver();
      const after = await startReceiver();
      const id = await channel(before.url);
      before.respondWith([answer]);
      if (table === "chat_ping") await ping(id);
      else await create("Task 1");
      const deps = dispatcherFor(workspace);
      await fanOut(deps.db);
      expect(await sendDue(deps)).toBe(1);
      await move(id, after.url);
      await dispatchOnce(deps);
      expect(before.received).toHaveLength(1);
      expect(lines(after)).toEqual([
        table === "chat_ping" ? "connected" : "Task 1",
      ]);
    },
  );
});

describe("a 429 from a chat service", () => {
  test.each([
    { told: undefined, waits: 30 },
    { told: 0, waits: 1 },
    { told: 90, waits: 90 },
    { told: 99_999_999, waits: Math.max(...chatRetryDelaysSeconds) },
  ])(
    "with Retry-After $told holds a notification for $waits seconds and never counts as an attempt",
    async ({ told, waits }) => {
      const { workspace, channel, create } = await team();
      const receiver = await startReceiver();
      await channel(receiver.url);
      receiver.respondWith(Array(chatMaxAttempts + 1).fill(slowDown(told)));
      await create("Task 1");
      const deps = dispatcherFor(workspace);
      await fanOut(deps.db);
      for (let sent = 0; sent <= chatMaxAttempts; sent += 1) {
        const before = await databaseTime(workspace);
        expect(await sendDue(deps)).toBe(1);
        const after = await databaseTime(workspace);
        await expectRetryScheduled(
          workspace,
          "chat_delivery",
          before,
          after,
          waits,
        );
        expect(await messagesIn(workspace, "chat_delivery")).toMatchObject([
          { state: "pending", attempt: 0, last_status: 429 },
        ]);
        await letPass(workspace, waits);
      }
      expect(await sendDue(deps)).toBe(1);
      expect(await messagesIn(workspace, "chat_delivery")).toMatchObject([
        { state: "succeeded", attempt: 1 },
      ]);
      expect(await disabledReason(workspace, "chat_integration")).toBeNull();
    },
  );

  test("drops a notification only once its event is older than 24 hours, and the channel posts the next one", async () => {
    const { workspace, channel, create } = await team();
    const receiver = await startReceiver();
    await channel(receiver.url);
    await create("Task 1");
    const deps = dispatcherFor(workspace);
    await fanOut(deps.db);
    const happened = (hoursAgo: number) =>
      workspace.pool.query(
        "UPDATE event SET occurred_at = now() - make_interval(hours => $1)",
        [hoursAgo],
      );
    receiver.respondWith([slowDown(600), slowDown(600)]);
    for (const hoursAgo of [25, 23]) {
      await happened(hoursAgo);
      expect(await sendDue(deps)).toBe(1);
      await letPass(workspace, longerThanAnyWait);
    }
    expect(lines(receiver)).toEqual(["Task 1", "Task 1"]);
    await happened(25);
    await create("Task 2");
    await dispatchOnce(deps);
    expect(lines(receiver).slice(2)).toEqual(["Task 2"]);
    const { rows } = await workspace.pool.query(
      "SELECT state, attempt, last_error FROM chat_delivery ORDER BY event_seq",
    );
    expect(rows).toEqual([
      { state: "dead", attempt: 0, last_error: "rate-limited" },
      { state: "succeeded", attempt: 1, last_error: null },
    ]);
    expect(await disabledReason(workspace, "chat_integration")).toBeNull();
  });

  test("counts for a test message, which is dropped after its last attempt while the channel stays on and posts its notifications", async () => {
    const { workspace, channel, create, ping } = await team();
    const receiver = await startReceiver();
    await ping(await channel(receiver.url));
    await create("Task 1");
    receiver.respondWith(Array(chatMaxAttempts).fill(slowDown()));
    const deps = dispatcherFor(workspace);
    await fanOut(deps.db);
    for (let attempt = 1; attempt <= chatMaxAttempts; attempt += 1) {
      const before = await databaseTime(workspace);
      expect(await sendDue(deps)).toBe(1);
      const after = await databaseTime(workspace);
      const last = attempt === chatMaxAttempts;
      expect(await messagesIn(workspace, "chat_ping")).toMatchObject([
        { state: last ? "dead" : "pending", attempt, last_status: 429 },
      ]);
      if (last) break;
      const delay = Math.max(30, chatRetryDelaysSeconds[attempt - 1] ?? 0);
      await expectRetryScheduled(workspace, "chat_ping", before, after, delay);
      await letPass(workspace, longerThanAnyWait);
    }
    expect(await disabledReason(workspace, "chat_integration")).toBeNull();
    await dispatchOnce(deps);
    expect(lines(receiver).slice(chatMaxAttempts)).toEqual(["Task 1"]);
  });
});

describe("an error while a request is sent", () => {
  const url = "http://127.0.0.1/hook";
  const throwsWhenSent = "http://%zz@127.0.0.1/hook";

  test("counts as a failed attempt of a webhook, which is disabled as failing after the last one", async () => {
    const workspace = await setUpWorkspace();
    const hook = await send(workspace.app, "POST", "/api/v1/webhooks", {
      as: workspace.admin,
      body: {
        resource: "workspace",
        url,
        filter: { types: ["actor.created"] },
      },
    });
    expect(hook.status, JSON.stringify(hook.body)).toBe(201);
    await workspace.pool.query("UPDATE webhook_subscription SET url = $1", [
      throwsWhenSent,
    ]);
    await addUser(workspace, "mia");
    const deps = dispatcherFor(workspace);
    await fanOut(deps.db);
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      expect(await sendDue(deps)).toBe(1);
      expect(await messagesIn(workspace, "webhook_delivery")).toEqual([
        {
          state: attempt < maxAttempts ? "pending" : "dead",
          attempt,
          last_status: null,
          last_error: "URI malformed",
        },
      ]);
      await workspace.pool.query(
        "UPDATE webhook_delivery SET next_attempt_at = now()",
      );
    }
    expect(await disabledReason(workspace, "webhook_subscription")).toBe(
      "failing",
    );
  });

  test("counts as a failed attempt of a chat channel, which is disabled as failing after the last one", async () => {
    const { workspace, channel, create } = await team();
    await channel(url);
    await workspace.pool.query("UPDATE chat_integration SET url = $1", [
      seal(secretKey, throwsWhenSent),
    ]);
    await create("Task 1");
    const deps = dispatcherFor(workspace);
    await fanOut(deps.db);
    for (let attempt = 1; attempt <= chatMaxAttempts; attempt += 1) {
      expect(await sendDue(deps)).toBe(1);
      expect(await messagesIn(workspace, "chat_delivery")).toMatchObject([
        { attempt, last_error: "URI malformed" },
      ]);
      await letPass(workspace, longerThanAnyWait);
    }
    expect(await disabledReason(workspace, "chat_integration")).toBe("failing");
  });
});
