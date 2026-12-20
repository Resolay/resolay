import { expect } from "vitest";
import { fanOut, sendDue } from "../src/events/dispatcher.ts";
import { dispatcherFor } from "./client.ts";
import type { Workspace } from "./fixtures.ts";
import type { Receiver } from "./receiver.ts";

type DeliveryTable =
  | "webhook_delivery"
  | "chat_delivery"
  | "chat_ping"
  | "push_delivery"
  | "push_test";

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
