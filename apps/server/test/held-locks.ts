import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";
import { onTestFinished, vi } from "vitest";
import type { Workspace } from "./fixtures.ts";

type HeldTransaction = {
  pid: number;
  query: (text: string, values?: unknown[]) => Promise<unknown>;
  end: (ending: "COMMIT" | "ROLLBACK") => Promise<void>;
};

export async function heldTransaction(
  workspace: Workspace,
): Promise<HeldTransaction> {
  const client = await workspace.pool.connect();
  let open = true;
  const end = async (ending: "COMMIT" | "ROLLBACK") => {
    if (!open) return;
    open = false;
    let failure: Error | undefined;
    try {
      await client.query(ending);
    } catch (error) {
      failure = error as Error;
      throw error;
    } finally {
      client.release(failure);
    }
  };
  raceOfThisTest().barriers.push(() => end("ROLLBACK"));
  try {
    const {
      rows: [backend],
    } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    if (!backend) throw new Error("The held connection has no backend");
    await client.query("BEGIN");
    return {
      pid: backend.pid,
      query: (text, values) => client.query(text, values),
      end,
    };
  } catch (error) {
    open = false;
    client.release(error as Error);
    throw error;
  }
}

type Race = {
  barriers: (() => void | Promise<void>)[];
  work: Promise<unknown>[];
};

let raceInProgress: Race | null = null;

export function raceOfThisTest(): Race {
  if (raceInProgress) return raceInProgress;
  const race: Race = { barriers: [], work: [] };
  raceInProgress = race;
  onTestFinished(async () => {
    raceInProgress = null;
    try {
      await Promise.allSettled(race.barriers.map((lift) => lift()));
    } finally {
      await Promise.allSettled(race.work);
    }
  });
  return race;
}

export function settledBeforeTeardown(work: Promise<unknown>): void {
  work.catch(() => undefined);
  raceOfThisTest().work.push(work);
}

export async function untilWaitingOnALock(
  workspace: Workspace,
  {
    waiters,
    atLeast = 1,
    blockedBy = null,
  }: {
    waiters: Promise<unknown>[];
    atLeast?: number;
    blockedBy?: number | null;
  },
): Promise<void> {
  let settled = false;
  const markSettled = () => {
    settled = true;
  };
  for (const waiter of waiters) waiter.then(markSettled, markSettled);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (settled) {
      throw new Error("The work finished without waiting on the held lock");
    }
    const {
      rows: [found],
    } = await workspace.pool.query<{ waiting: number }>(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'
         AND ($1::int IS NULL OR $1 = ANY(pg_blocking_pids(pid)))`,
      [blockedBy],
    );
    if ((found?.waiting ?? 0) >= atLeast) return;
    await sleep(5);
  }
  throw new Error("The work did not wait on the held lock within 5 seconds");
}

export async function runInLockOrder<T>(
  workspace: Workspace,
  gate: HeldTransaction,
  first: () => Promise<T>,
  second: () => Promise<T>,
): Promise<[T, T]> {
  const earlier = first();
  settledBeforeTeardown(earlier);
  await untilWaitingOnALock(workspace, {
    waiters: [earlier],
    blockedBy: gate.pid,
  });
  const later = second();
  settledBeforeTeardown(later);
  await untilWaitingOnALock(workspace, {
    waiters: [earlier, later],
    atLeast: 2,
  });
  await gate.end("COMMIT");
  return Promise.all([earlier, later]);
}

export function holdTaskSummary(workspace: Workspace) {
  return holdQuery(
    workspace,
    (sql) =>
      sql.includes('"task"."title", "status"."type"') &&
      sql.includes('"task"."id" in'),
  );
}

export function holdQuery(
  workspace: Workspace,
  matches: (sql: string) => boolean,
  on: Pick<pg.ClientBase, "query"> = workspace.pool as never,
) {
  const queried = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const original = on.query;
  const query = vi.spyOn(on, "query").mockImplementation(
    new Proxy(original, {
      apply(target, receiver, args) {
        const [config] = args;
        const sql = typeof config === "string" ? config : config?.text;
        if (sql !== undefined && matches(sql)) {
          query.mockRestore();
          queried.resolve();
          return resume.promise.then(() =>
            Reflect.apply(target, receiver, args),
          );
        }
        return Reflect.apply(target, receiver, args);
      },
    }),
  );
  raceOfThisTest().barriers.push(() => {
    query.mockRestore();
    resume.resolve();
  });
  return { queried: queried.promise, resume: resume.resolve };
}
