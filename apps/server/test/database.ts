import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { inject } from "vitest";
import {
  connectionsPerTestPool,
  positiveSafeInteger,
} from "./connection-budget.ts";
import {
  backendExitTimeoutMs,
  retainPermitUntilBackendExit,
  terminateBackends,
} from "./connection-permits.ts";
import { templateDatabase } from "./postgres.global.ts";

export type TestDatabase = { url: string; pool: TestPool };

const idleConnectionKeptForMilliseconds = 1_000;
export const poolDrainMs = 1_000;
const forcedPoolCloseMs = 1_000;
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;

type PoolScope = { name: string; pools: TestPool[]; closed: boolean };

let filePoolScope: PoolScope;
const testPoolScope = new AsyncLocalStorage<PoolScope>();

export class TestPool extends pg.Pool {
  declare readonly _pendingQueue: { callback: (error: Error) => void }[];
  declare readonly _remove: (client: pg.Client, callback?: () => void) => void;
  declare readonly _pulseQueue: () => void;
  readonly scopeName: string;
  readonly sockets = new Map<pg.Client, Promise<void>>();
  readonly checkedOut = new Set<pg.Client>();
  #closing?: Promise<void>;

  constructor(scopeName: string, options: pg.PoolConfig) {
    super({
      ...options,
      Client: class extends pg.Client {
        constructor(config?: pg.ClientConfig) {
          super(config);
          pool.sockets.set(
            this,
            new Promise<void>((resolve) => {
              this.connection.stream.once("close", () => {
                pool.sockets.delete(this);
                pool.checkedOut.delete(this);
                resolve();
              });
            }),
          );
        }
      },
    });
    const pool = this;
    this.scopeName = scopeName;
    this.on("acquire", (client) => this.checkedOut.add(client));
    this.on("release", (_, client) => this.checkedOut.delete(client));
  }

  override connect(): Promise<pg.PoolClient>;
  override connect(callback: Parameters<pg.Pool["connect"]>[0]): void;
  override connect(callback?: Parameters<pg.Pool["connect"]>[0]) {
    if (this.#closing) {
      const error = new Error(
        "Cannot use a pool after calling end on the pool",
      );
      return callback
        ? callback(error, undefined, () => {})
        : Promise.reject(error);
    }
    return callback ? super.connect(callback) : super.connect();
  }

  close(): Promise<void> {
    if (!this.#closing) {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      this.#closing = promise;
      void drainPool(this).then(resolve, reject);
    }
    return this.#closing;
  }
}

async function withDeadline(work: Promise<unknown>, ms: number, error: Error) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timeout = realSetTimeout(() => reject(error), ms);
      }),
    ]);
  } finally {
    realClearTimeout(timeout);
  }
}

async function drainPool(pool: TestPool) {
  const { sockets, checkedOut, scopeName } = pool;
  try {
    const ended = pool.end();
    await withDeadline(
      Promise.all([ended, ...sockets.values()]),
      poolDrainMs,
      new Error(`Pool drain exceeded ${poolDrainMs} ms`),
    );
    if (pool.waitingCount)
      throw new Error("Pool ended with queued checkout requests");
  } catch (cause) {
    const pending = pool.waitingCount + sockets.size - checkedOut.size;
    const message = `Failed to close pool for "${scopeName}" (${checkedOut.size} checked out, ${pending} pending)`;
    const error = new Error(message, { cause });
    const backendExit = Promise.withResolvers<void>();
    void backendExit.promise.catch(() => {});
    const pids: number[] = [];
    for (const client of sockets.keys()) {
      const pid = retainPermitUntilBackendExit(client, backendExit.promise);
      if (pid !== undefined) pids.push(pid);
      pool._remove(client);
      client.connection.stream.destroy();
    }
    for (const request of pool._pendingQueue.splice(0)) request.callback(error);
    pool._pulseQueue();
    const termination = terminateBackends(
      pids,
      AbortSignal.timeout(backendExitTimeoutMs),
    ).then(backendExit.resolve, (terminateError) => {
      backendExit.reject(terminateError);
      throw terminateError;
    });
    void termination.catch(() => {});
    try {
      await withDeadline(
        Promise.all([...sockets.values(), termination]),
        forcedPoolCloseMs,
        new Error(
          `Connections still open after ${forcedPoolCloseMs} ms of forced pool close`,
        ),
      );
    } catch (forceError) {
      throw new AggregateError([error, forceError], message);
    }
    throw error;
  }
}

export function closePool(pool: TestPool): Promise<void> {
  return pool.close();
}

async function closePools(scope: PoolScope) {
  scope.closed = true;
  const results = await Promise.allSettled(
    scope.pools.splice(0).map(closePool),
  );
  const errors = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new AggregateError(
      errors,
      `Failed to close pools for "${scope.name}"`,
    );
}

export function startFilePoolScope(name: string) {
  const scope = { name, pools: [], closed: false };
  filePoolScope = scope;
  return () => closePools(scope);
}

export async function runInTestPoolScope(
  name: string,
  run: () => Promise<void>,
) {
  const scope = { name, pools: [], closed: false };
  try {
    await testPoolScope.run(scope, run);
  } catch (error) {
    try {
      await closePools(scope);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `Test and pool cleanup failed for "${name}"`,
      );
    }
    throw error;
  }
  await closePools(scope);
}

export function createTestPool(
  url: string,
  options?: Pick<
    pg.PoolConfig,
    "connectionTimeoutMillis" | "idleTimeoutMillis" | "max" | "options"
  >,
): TestPool {
  const scope = testPoolScope.getStore() ?? filePoolScope;
  if (scope.closed)
    throw new Error("Cannot open a pool after its test scope closes");
  const max = positiveSafeInteger(
    options?.max === undefined ? connectionsPerTestPool : options.max,
    "Test pool max",
  );
  const pool = new TestPool(scope.name, {
    connectionString: url,
    idleTimeoutMillis: idleConnectionKeptForMilliseconds,
    ...options,
    max,
  });
  scope.pools.push(pool);
  return pool;
}

export async function createDatabase(
  from: "migrated" | "empty" | Pick<TestDatabase, "url"> = "migrated",
  options?: string,
) {
  const adminUrl = inject("postgresAdminUrl");
  const name = `test_${randomUUID().replaceAll("-", "")}`;
  const url = adminUrl.replace(/\/postgres$/, `/${name}`);
  const admin = new pg.Client({ connectionString: adminUrl });
  try {
    await admin.connect();
    const template =
      from === "migrated"
        ? templateDatabase
        : from === "empty"
          ? "template0"
          : new URL(from.url).pathname.slice(1);
    await admin.query(
      `CREATE DATABASE ${name} TEMPLATE ${template} STRATEGY FILE_COPY`,
    );
  } finally {
    await admin.end();
  }
  return { url, pool: createTestPool(url, { options }) };
}
