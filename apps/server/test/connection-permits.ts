import pg from "pg";
import {
  connectionsPerWorker,
  positiveSafeInteger,
} from "./connection-budget.ts";

export const connectionPermitWaitMs = 1_000;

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
        clearTimeout(timeout);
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
      const timeout = setTimeout(() => {
        clear();
        reject(
          new Error(
            `Exceeded the test connection budget of ${this.#limit} per worker (${this.#held} held) after waiting ${connectionPermitWaitMs} ms`,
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
const clientPrototype: pg.Client & {
  [workerBudgetKey]?: {
    endpoint: URL;
    permits: ConnectionPermits;
  };
} = pg.Client.prototype;

export function installConnectionPermits(adminUrl: string) {
  const endpoint = new URL(adminUrl);
  const existing = clientPrototype[workerBudgetKey];
  if (existing) {
    existing.endpoint = endpoint;
    return;
  }
  const permits = new ConnectionPermits(connectionsPerWorker);
  const budget = { endpoint, permits };
  clientPrototype[workerBudgetKey] = budget;
  const originalConnect = clientPrototype.connect;
  const originalEnd = clientPrototype.end;
  const attempted = new WeakSet<pg.Client>();
  const waiting = new WeakSet<pg.Client>();

  function connect(this: pg.Client): Promise<pg.Client>;
  function connect(
    this: pg.Client,
    callback: Parameters<pg.Client["connect"]>[0],
  ): void;
  function connect(
    this: pg.Client,
    callback?: Parameters<pg.Client["connect"]>[0],
  ) {
    if (
      this.host !== budget.endpoint.hostname ||
      this.port !== Number(budget.endpoint.port || 5432)
    ) {
      return callback
        ? originalConnect.call(this, callback)
        : (originalConnect as () => Promise<pg.Client>).call(this);
    }

    const start = (done: (error: Error | null, client: pg.Client) => void) => {
      if (attempted.has(this)) {
        queueMicrotask(() =>
          done(new Error("Cannot reconnect a client"), this),
        );
        return;
      }
      attempted.add(this);
      waiting.add(this);
      const stream = this.connection.stream;
      const abort = new AbortController();
      const closed = new Error("Connection closed before it was ready");
      let release: (() => void) | undefined;
      let finished = false;
      const finish = (error: Error | null) => {
        if (finished) return;
        finished = true;
        if (error) this.connection.stream.destroy();
        done(error, this);
      };
      stream.once("close", () => {
        release?.();
        abort.abort(closed);
        queueMicrotask(() => finish(closed));
      });
      permits.acquire(abort.signal).then(
        (permit) => {
          waiting.delete(this);
          if (stream.destroyed) {
            permit();
            finish(closed);
            return;
          }
          release = permit;
          try {
            originalConnect.call(this, finish);
          } catch (error) {
            finish(error as Error);
          }
        },
        (error: Error) => {
          waiting.delete(this);
          finish(error);
        },
      );
    };

    if (callback) {
      start(callback as (error: Error | null, client: pg.Client) => void);
      return;
    }
    return new Promise<pg.Client>((resolve, reject) => {
      start((error, client) => (error ? reject(error) : resolve(client)));
    });
  }

  function end(this: pg.Client): Promise<void>;
  function end(this: pg.Client, callback: (error: Error) => void): void;
  function end(this: pg.Client, callback?: (error: Error) => void) {
    if (waiting.has(this)) this.connection.stream.destroy();
    return callback
      ? originalEnd.call(this, callback)
      : (originalEnd as () => Promise<void>).call(this);
  }

  clientPrototype.connect = connect;
  clientPrototype.end = end;
}

export function workerConnectionPermits() {
  const budget = clientPrototype[workerBudgetKey];
  if (!budget) throw new Error("Test connection permits were not installed");
  return budget.permits;
}
