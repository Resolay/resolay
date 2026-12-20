import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import {
  backendControlConnectionsPerWorker,
  connectionsPerWorker,
  positiveSafeInteger,
} from "./connection-budget.ts";

const connectionPermitWaitMs = 1_000;
export const connectionPermitTimeoutCode = "TEST_CONNECTION_PERMIT_TIMEOUT";
const backendExitPollMs = 10;
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;
const realDelay = delay;

export class ConnectionPermits {
  #held = 0;
  #waiters = new Set<() => void>();
  readonly #limit: number;

  constructor(limit: number) {
    this.#limit = positiveSafeInteger(limit, "Test connection permit limit");
  }

  get held() {
    return this.#held;
  }

  get waiting() {
    return this.#waiters.size;
  }

  async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (this.#held < this.#limit) return this.#hold();

    return new Promise((resolve, reject) => {
      const clear = () => {
        realClearTimeout(timeout);
        this.#waiters.delete(grant);
        signal.removeEventListener("abort", abort);
      };
      const abort = () => {
        clear();
        reject(signal.reason);
      };
      const grant = () => {
        clear();
        resolve(this.#hold());
      };
      const timeout = realSetTimeout(() => {
        clear();
        reject(
          Object.assign(
            new Error(
              `Exceeded the test connection budget of ${this.#limit} per worker (${this.#held} held) after waiting ${connectionPermitWaitMs} ms`,
            ),
            { code: connectionPermitTimeoutCode },
          ),
        );
      }, connectionPermitWaitMs);
      this.#waiters.add(grant);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  #hold(): () => void {
    this.#held++;
    return () => {
      this.#held--;
      this.#waiters.values().next().value?.();
    };
  }
}

const workerBudgetKey = Symbol.for("resolay.test.workerConnectionBudget");
type ClientInternals = pg.Client & {
  processID: number | null;
  _queryable: boolean;
  _errorAllQueries(error: Error): void;
};

const clientPrototype: pg.Client & {
  [workerBudgetKey]?: {
    endpoint: URL;
    permits: ConnectionPermits;
    controlPermits: ConnectionPermits;
    connectControl(client: pg.Client): Promise<pg.Client>;
    clients: WeakMap<pg.Client, { backendExit?: Promise<void> }>;
  };
} = pg.Client.prototype;

export function installConnectionPermits(adminUrl: string) {
  const endpoint = new URL(adminUrl);
  const existing = clientPrototype[workerBudgetKey];
  if (existing) {
    existing.endpoint = endpoint;
    return;
  }
  const originalConnect = clientPrototype.connect;
  const originalEnd = clientPrototype.end;
  const budget = {
    endpoint,
    permits: new ConnectionPermits(connectionsPerWorker),
    controlPermits: new ConnectionPermits(backendControlConnectionsPerWorker),
    connectControl: (client: pg.Client) =>
      (originalConnect as () => Promise<pg.Client>).call(client),
    clients: new WeakMap<pg.Client, { backendExit?: Promise<void> }>(),
  };
  clientPrototype[workerBudgetKey] = budget;
  const attempted = new WeakSet<pg.Client>();
  const waiting = new WeakMap<pg.Client, () => Promise<void>>();

  function connect(this: pg.Client): Promise<pg.Client>;
  function connect(
    this: pg.Client,
    callback: Parameters<pg.Client["connect"]>[0],
  ): void;
  function connect(
    this: pg.Client,
    callback?: Parameters<pg.Client["connect"]>[0],
  ) {
    if (this.port !== Number(budget.endpoint.port || 5432)) {
      return callback
        ? originalConnect.call(this, callback)
        : (originalConnect as () => Promise<pg.Client>).call(this);
    }

    const start = (done: (error: Error | null) => void) => {
      if (attempted.has(this)) {
        queueMicrotask(() => done(new Error("Cannot reconnect a client")));
        return;
      }
      attempted.add(this);
      const stream = this.connection.stream;
      const abort = new AbortController();
      const closed = new Error("Connection closed before it was ready");
      const clientState: { backendExit?: Promise<void> } = {};
      let permit: (() => void) | undefined;
      let finished = false;
      const finish = (error: Error | null) => {
        if (finished) return;
        finished = true;
        if (error) this.connection.stream.destroy();
        done(error);
      };
      stream.once("close", () => {
        budget.clients.delete(this);
        if (clientState.backendExit && permit) {
          void clientState.backendExit.then(permit);
        } else {
          permit?.();
        }
        abort.abort(closed);
        if (permit) queueMicrotask(() => finish(closed));
      });
      const failBeforeConnect = (error: Error) => {
        const client = this as ClientInternals;
        client._queryable = false;
        client._errorAllQueries(error);
        finish(error);
        return new Promise<void>((resolve) => {
          process.nextTick(() => {
            waiting.delete(this);
            resolve();
          });
        });
      };
      const started = budget.permits
        .acquire(abort.signal)
        .then(async (release) => {
          if (stream.destroyed) {
            release();
            await failBeforeConnect(closed);
            return;
          }
          waiting.delete(this);
          permit = release;
          budget.clients.set(this, clientState);
          try {
            originalConnect.call(this, finish);
          } catch (error) {
            finish(error as Error);
          }
        }, failBeforeConnect);
      waiting.set(this, () => {
        abort.abort(closed);
        stream.destroy();
        return started;
      });
    };

    if (callback) {
      start((error) => {
        if (error) {
          (callback as (error: Error) => void)(error);
        } else {
          (callback as (error: null, client: pg.Client) => void)(null, this);
        }
      });
      return;
    }
    return new Promise<pg.Client>((resolve, reject) => {
      start((error) => (error ? reject(error) : resolve(this)));
    });
  }

  function end(this: pg.Client): Promise<void>;
  function end(this: pg.Client, callback: (error: Error) => void): void;
  function end(this: pg.Client, callback?: (error: Error) => void) {
    const cancel = waiting.get(this);
    if (cancel) {
      const cancelled = cancel();
      if (callback) {
        void cancelled.then(() => (callback as () => void)());
        return;
      }
      return cancelled;
    }
    return callback
      ? originalEnd.call(this, callback)
      : (originalEnd as () => Promise<void>).call(this);
  }

  clientPrototype.connect = connect;
  clientPrototype.end = end;
}

function workerBudget() {
  const budget = clientPrototype[workerBudgetKey];
  if (!budget) throw new Error("Test connection permits were not installed");
  return budget;
}

export function workerConnectionPermits() {
  return workerBudget().permits;
}

export function retainPermitUntilBackendExit(
  client: pg.Client,
  backendExit: Promise<void>,
) {
  const state = workerBudget().clients.get(client);
  const pid = (client as ClientInternals).processID;
  if (!state || !pid) return;
  state.backendExit = backendExit;
  return pid;
}

export async function terminateBackends(pids: number[], signal: AbortSignal) {
  if (!pids.length) return;
  const { endpoint, controlPermits, connectControl } = workerBudget();
  const release = await controlPermits.acquire(signal);
  if (signal.aborted) {
    release();
    signal.throwIfAborted();
  }
  const client = new pg.Client(endpoint.href);
  const stream = client.connection.stream;
  const destroy = () => stream.destroy();
  stream.once("close", release);
  signal.addEventListener("abort", destroy, { once: true });
  client.on("error", destroy);
  try {
    await connectControl(client);
    await client.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid = ANY($1::int[])",
      [pids],
    );
    while (
      (
        await client.query(
          "SELECT pid FROM pg_stat_activity WHERE pid = ANY($1::int[])",
          [pids],
        )
      ).rows.length
    ) {
      await realDelay(backendExitPollMs, undefined, { signal });
    }
  } finally {
    try {
      await client.end();
    } finally {
      signal.removeEventListener("abort", destroy);
    }
  }
}
