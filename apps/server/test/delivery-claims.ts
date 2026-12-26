import { expect } from "vitest";
import { fanOut, sendDue } from "../src/events/dispatcher.ts";
import { dispatcherFor } from "./client.ts";
import type { Workspace } from "./fixtures.ts";
import {
  heldTransaction,
  raceOfThisTest,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import type { Receiver } from "./receiver.ts";

type DeliveryTable =
  | "webhook_delivery"
  | "chat_delivery"
  | "chat_ping"
  | "push_delivery"
  | "push_test";

async function readDelivery(workspace: Workspace, table: DeliveryTable) {
  const { rows } = await workspace.pool.query(
    `SELECT state, attempt, next_attempt_at::text, last_status, last_error FROM ${table}`,
  );
  return rows;
}

export async function databaseTime(workspace: Workspace): Promise<string> {
  const { rows } = await workspace.pool.query<{ timestamp: string }>(
    "SELECT clock_timestamp()::text AS timestamp",
  );
  const time = rows[0]?.timestamp;
  if (time === undefined) throw new Error("Database clock returned no time");
  return time;
}

export async function expectRetryScheduled(
  workspace: Workspace,
  table: DeliveryTable,
  before: string,
  after: string,
  delay: number,
): Promise<void> {
  const { rows } = await workspace.pool.query<{ scheduled: boolean }>(
    `SELECT next_attempt_at BETWEEN
      $1::timestamptz + make_interval(secs => $3) AND
      $2::timestamptz + make_interval(secs => $3) AS scheduled
      FROM ${table}`,
    [before, after, delay],
  );
  expect(rows).toEqual([{ scheduled: true }]);
}

export async function expectStalledWorkerLeavesLaterDeliveryIntact(
  workspace: Workspace,
  table: DeliveryTable,
  receiver: Receiver,
): Promise<void> {
  const deps = dispatcherFor(workspace);
  await fanOut(deps.db);
  const renewed = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const transaction = deps.db.transaction.bind(deps.db);
  let renewing = false;
  let stalled = false;
  let now = 0;
  deps.monotonicNow = () => {
    renewing = true;
    return now;
  };
  deps.db.transaction = async (work, config) => {
    const isRenewal = renewing;
    renewing = false;
    const result = await transaction(work, config);
    if (isRenewal && !stalled) {
      stalled = true;
      renewed.resolve();
      await resume.promise;
    }
    return result;
  };
  const stale = sendDue(deps);
  settledBeforeTeardown(stale);
  raceOfThisTest().barriers.push(() => resume.resolve());
  try {
    await Promise.race([renewed.promise, stale]);
    expect(stalled).toBe(true);
    expect(receiver.requestsStarted).toBe(0);
    expect(await readDelivery(workspace, table)).toMatchObject([
      { state: "pending", attempt: 0, last_status: null, last_error: null },
    ]);
    now += 61_000;
    await workspace.pool.query(`UPDATE ${table} SET next_attempt_at = now()`);
    expect(await sendDue(dispatcherFor(workspace))).toBe(1);
    const succeeded = await readDelivery(workspace, table);
    expect(succeeded).toMatchObject([
      { state: "succeeded", attempt: 1, last_status: 204, last_error: null },
    ]);
    resume.resolve();
    expect(await stale).toBe(1);
    expect(receiver.received).toHaveLength(1);
    expect(receiver.requestsStarted).toBe(1);
    expect(await readDelivery(workspace, table)).toEqual(succeeded);
  } finally {
    resume.resolve();
    await Promise.allSettled([stale]);
  }
}

export async function expectRefusedSendsExhaustRetries(
  workspace: Workspace,
  table: DeliveryTable,
  receiver: Receiver,
  retryDelays: readonly number[],
): Promise<void> {
  const deps = dispatcherFor(workspace);
  let now = 0;
  deps.monotonicNow = () => {
    const read = now;
    now += 40_000;
    return read;
  };
  await fanOut(deps.db);
  for (const [index, delay] of retryDelays.entries()) {
    const before = await databaseTime(workspace);
    expect(await sendDue(deps)).toBe(1);
    const after = await databaseTime(workspace);
    expect(await readDelivery(workspace, table)).toMatchObject([
      {
        state: "pending",
        attempt: index + 1,
        last_status: null,
        last_error: "delivery-send-budget-exhausted",
      },
    ]);
    await expectRetryScheduled(workspace, table, before, after, delay);
    expect(await sendDue(deps)).toBe(0);
    await workspace.pool.query(`UPDATE ${table} SET next_attempt_at = now()`);
  }
  expect(await sendDue(deps)).toBe(1);
  expect(await readDelivery(workspace, table)).toMatchObject([
    {
      state: "dead",
      attempt: retryDelays.length + 1,
      last_status: null,
      last_error: "delivery-send-budget-exhausted",
    },
  ]);
  expect(await sendDue(deps)).toBe(0);
  expect(receiver.requestsStarted).toBe(0);
}

export async function expectLostClaimBeforeSend(
  workspace: Workspace,
  table: DeliveryTable,
  receiver: Receiver,
): Promise<void> {
  const deps = dispatcherFor(workspace);
  await fanOut(deps.db);
  await workspace.pool.query(`
    CREATE FUNCTION replace_claim() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN
      UPDATE ${table} SET next_attempt_at = NEW.next_attempt_at + interval '1 minute'
      WHERE next_attempt_at = NEW.next_attempt_at;
      RETURN NEW;
    END $body$;
    CREATE TRIGGER replace_claim AFTER UPDATE ON ${table}
      FOR EACH ROW WHEN (OLD.next_attempt_at <= now() AND NEW.next_attempt_at > now())
      EXECUTE FUNCTION replace_claim();`);
  expect(await sendDue(deps)).toBe(1);
  expect(receiver.received).toHaveLength(0);
  const { rows } = await workspace.pool.query(
    `SELECT state, attempt, last_status, last_error FROM ${table}`,
  );
  expect(rows).toEqual([
    { state: "pending", attempt: 0, last_status: null, last_error: null },
  ]);
}

export async function expectNoRequestAfterReceiverChange(
  workspace: Workspace,
  receiver: Receiver,
  change: () => Promise<unknown>,
): Promise<void> {
  const deps = dispatcherFor(workspace);
  await fanOut(deps.db);
  const renewing = Promise.withResolvers<void>();
  const changed = Promise.withResolvers<void>();
  let isRenewal = false;
  const monotonicNow = () => {
    isRenewal = true;
    return performance.now();
  };
  const db = new Proxy(deps.db, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "transaction") return value;
      return async (...inputs: unknown[]) => {
        if (isRenewal) {
          renewing.resolve();
          await changed.promise;
        }
        return Reflect.apply(value, target, inputs);
      };
    },
  });
  const sent = sendDue({ ...deps, db, monotonicNow });
  await renewing.promise;
  await change();
  changed.resolve();
  expect(await sent).toBe(1);
  expect(receiver.received).toHaveLength(0);
}

export async function expectLostClaimDuringSend(
  workspace: Workspace,
  table: DeliveryTable,
  receiver: Receiver,
  staleStatus: number,
): Promise<void> {
  const deps = dispatcherFor(workspace);
  await fanOut(deps.db);
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  receiver.respondWith([
    { status: staleStatus, beforeReplying: () => first.promise },
    { status: 204, beforeReplying: () => second.promise },
  ]);
  const read = async () =>
    (
      await workspace.pool.query(
        `SELECT state, attempt, next_attempt_at::text, last_status, last_error FROM ${table}`,
      )
    ).rows;
  const stale = sendDue(deps);
  let current: Promise<number> | undefined;
  try {
    expect(await receiver.waitFor(1)).toHaveLength(1);
    await workspace.pool.query(`UPDATE ${table} SET next_attempt_at = now()`);
    current = sendDue(dispatcherFor(workspace));
    expect(await receiver.waitFor(2)).toHaveLength(2);
    const claimed = await read();
    expect(claimed).toMatchObject([{ state: "pending", attempt: 0 }]);
    first.resolve();
    expect(await stale).toBe(1);
    expect(await read()).toEqual(claimed);
    second.resolve();
    expect(await current).toBe(1);
    expect(await read()).toMatchObject([
      { state: "succeeded", attempt: 1, last_status: 204, last_error: null },
    ]);
  } finally {
    first.resolve();
    second.resolve();
    await Promise.allSettled([stale, current]);
  }
}

const receiverOf = {
  webhook_delivery: "webhook_subscription",
  chat_delivery: "chat_integration",
  chat_ping: "chat_integration",
  push_delivery: "push_subscription",
  push_test: "push_subscription",
};

export async function expectReceiverLockedFirst(
  workspace: Workspace,
  table: DeliveryTable,
  receiver: Receiver,
  count = 1,
): Promise<void> {
  const deps = dispatcherFor(workspace);
  await fanOut(deps.db);
  const holder = await heldTransaction(workspace);
  await holder.query(`SELECT id FROM ${receiverOf[table]} FOR UPDATE`);
  receiver.respondWith(Array.from({ length: count }, () => ({ status: 410 })));
  const sending = sendDue(deps);
  settledBeforeTeardown(sending);
  await untilWaitingOnALock(workspace, { waiters: [sending], atLeast: count });
  expect(receiver.received).toHaveLength(count);
  const { rowCount } = await workspace.pool.query(
    `SELECT 1 FROM ${table} FOR UPDATE NOWAIT`,
  );
  expect(rowCount).toBe(count);
  await holder.query(`DELETE FROM ${receiverOf[table]}`);
  await holder.end("COMMIT");
  expect(await sending).toBe(count);
  expect((await workspace.pool.query(`SELECT 1 FROM ${table}`)).rows).toEqual(
    [],
  );
}

export async function sendDueWhileMembershipsFail(
  workspace: Workspace,
): Promise<number> {
  await workspace.pool.query(
    "ALTER TABLE project_member RENAME TO project_member_offline",
  );
  try {
    return await sendDue(dispatcherFor(workspace));
  } finally {
    await workspace.pool.query(
      "ALTER TABLE project_member_offline RENAME TO project_member",
    );
  }
}

export async function expectExpiredClaimIgnored(
  workspace: Workspace,
  table: DeliveryTable,
  receiver: Receiver,
  outcome: number | "drop" | "exception",
): Promise<void> {
  const deps = dispatcherFor(workspace);
  await fanOut(deps.db);
  const reply = typeof outcome === "number";
  if (reply) receiver.respondWith([{ status: outcome }]);
  if (outcome === "drop") {
    await workspace.pool.query("UPDATE notification SET read_at = now()");
  }
  await workspace.pool.query(`
    CREATE FUNCTION expire_lease() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN
      NEW.next_attempt_at := clock_timestamp() - interval '1 minute';
      RETURN NEW;
    END $body$;
    CREATE TRIGGER expire_lease BEFORE UPDATE ON ${table}
      FOR EACH ROW WHEN (OLD.next_attempt_at ${reply ? ">" : "<="} now() AND NEW.attempt = OLD.attempt)
      EXECUTE FUNCTION expire_lease();`);
  expect(
    await (outcome === "exception"
      ? sendDueWhileMembershipsFail(workspace)
      : sendDue(deps)),
  ).toBe(1);
  expect(receiver.received).toHaveLength(reply ? 1 : 0);
  const { rows } = await workspace.pool.query(
    `SELECT state, attempt, last_status, last_error, next_attempt_at < now() AS expired FROM ${table}`,
  );
  expect(rows).toEqual([
    {
      state: "pending",
      attempt: 0,
      last_status: null,
      last_error: null,
      expired: true,
    },
  ]);
}

export async function expectLeaseExpiresWhileBlocked(
  workspace: Workspace,
  table: DeliveryTable,
  receiver: Receiver,
  operation: "renewal" | number,
): Promise<void> {
  const deps = dispatcherFor(workspace);
  await fanOut(deps.db);
  const renewal = operation === "renewal";
  await workspace.pool.query(`
    CREATE FUNCTION shorten_lease() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN
      NEW.next_attempt_at := clock_timestamp() + interval '1 second';
      RETURN NEW;
    END $body$;
    CREATE TRIGGER shorten_lease BEFORE UPDATE ON ${table}
      FOR EACH ROW WHEN (OLD.next_attempt_at ${renewal ? "<=" : ">"} now() AND NEW.attempt = OLD.attempt)
      EXECUTE FUNCTION shorten_lease();`);

  const holder = await heldTransaction(workspace);
  const lockDelivery = async () => {
    await holder.query(`SELECT 1 FROM ${table} FOR UPDATE`);
  };
  const gate = renewal ? await heldTransaction(workspace) : null;
  if (gate) {
    await gate.query("LOCK TABLE event IN ACCESS EXCLUSIVE MODE");
  } else if (typeof operation === "number") {
    receiver.respondWith([{ status: operation, beforeReplying: lockDelivery }]);
  }
  const sending = sendDue(deps);
  settledBeforeTeardown(sending);
  if (gate) {
    await untilWaitingOnALock(workspace, {
      waiters: [sending],
      blockedBy: gate.pid,
    });
    await lockDelivery();
    await gate.end("ROLLBACK");
  }
  await untilWaitingOnALock(workspace, {
    waiters: [sending],
    blockedBy: holder.pid,
  });
  const { rows } = await workspace.pool.query(
    `SELECT next_attempt_at::text, next_attempt_at > clock_timestamp() AS live FROM ${table}`,
  );
  expect(rows).toMatchObject([{ live: true }]);
  await holder.query(`SELECT pg_sleep_until(next_attempt_at) FROM ${table}`);
  await holder.end("ROLLBACK");
  expect(await sending).toBe(1);
  expect(receiver.received).toHaveLength(renewal ? 0 : 1);
  expect(
    (
      await workspace.pool.query(
        `SELECT state, attempt, last_status, last_error, next_attempt_at::text,
            next_attempt_at <= clock_timestamp() AS expired FROM ${table}`,
      )
    ).rows,
  ).toEqual([
    {
      state: "pending",
      attempt: 0,
      last_status: null,
      last_error: null,
      next_attempt_at: rows[0].next_attempt_at,
      expired: true,
    },
  ]);
}
