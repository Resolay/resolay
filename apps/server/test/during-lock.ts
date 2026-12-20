import { sql } from "drizzle-orm";
import type pg from "pg";
import { expect, vi } from "vitest";
import { database, one, type Transaction } from "../src/db/client.ts";

export async function requestDuringChange<Result>(
  { pool }: { pool: pg.Pool },
  {
    lock,
    request,
    beforeCommit,
  }: {
    lock: (tx: Transaction) => Promise<unknown>;
    request: () => Promise<Result>;
    beforeCommit?: (tx: Transaction, waitingPid: number) => unknown;
  },
): Promise<Result> {
  let settled: Promise<unknown> | undefined;
  try {
    const { response } = await database(pool).transaction(async (tx) => {
      await lock(tx);
      const { rows } = await tx.execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid`,
      );
      const { pid } = one(rows);
      const response = request();
      settled = Promise.allSettled([response]);
      const waitingPid = await vi.waitFor(
        async () => {
          const blocked = await pool.query<{ pid: number }>(
            "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))",
            [pid],
          );
          expect(blocked.rowCount).toBe(1);
          return one(blocked.rows).pid;
        },
        { timeout: 3000 },
      );
      await beforeCommit?.(tx, waitingPid);
      return { response };
    });
    return response;
  } finally {
    await settled;
  }
}

export async function waitersOnLocks(pool: pg.Pool, count: number) {
  await vi.waitFor(
    async () => {
      const { rows } = await pool.query(
        "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      );
      expect(rows[0].count).toBe(count);
    },
    { timeout: 3000 },
  );
}
