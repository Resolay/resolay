import type { ListedTask } from "@resolay/schema";
import type { QueryFunctionContext, QueryKey } from "@tanstack/react-query";

const queues = new Map<string, Promise<unknown>>();

export const taskWritesUnderWay = () => queues.size > 0;

export function inTurn<Result>(
  taskId: string,
  write: () => Promise<Result>,
): Promise<Result> {
  const written = (queues.get(taskId) ?? Promise.resolve()).then(write);
  const settled = written.catch(() => undefined);
  queues.set(taskId, settled);
  void settled.then(() => {
    if (queues.get(taskId) === settled) queues.delete(taskId);
  });
  return written;
}

const sending = new Set<Promise<unknown>>();

export async function withASlot<Result>(send: () => Promise<Result>) {
  while (sending.size === 4) await Promise.race(sending);
  const sent = send();
  const done: Promise<unknown> = sent
    .catch(() => undefined)
    .then(() => sending.delete(done));
  sending.add(done);
  return sent;
}

export function withNewerVersions<Row extends object>(
  rows: readonly Row[],
  others: readonly Row[],
  identity: keyof Row,
  version: keyof Row,
): Row[] {
  const byIdentity = new Map(others.map((other) => [other[identity], other]));
  return rows.map((row) => {
    const other = byIdentity.get(row[identity]);
    return other && other[version] > row[version] ? { ...row, ...other } : row;
  });
}

type VersionedTask = { id: string; version: number };

export function keepingANewerShownTask<
  Task extends VersionedTask,
  Key extends QueryKey,
>(
  fetchTask: (context: QueryFunctionContext<Key>) => Promise<Task>,
): (context: QueryFunctionContext<Key>) => Promise<Task> {
  return async (context) => {
    const fetched = await fetchTask(context);
    const shown =
      context.client.getQueryData<Task>(context.queryKey) ?? fetched;
    return withNewerVersions([fetched], [shown], "id", "version")[0] ?? fetched;
  };
}

export function keepingNewerShownTasks<Key extends QueryKey>(
  fetchTasks: (context: QueryFunctionContext<Key>) => Promise<ListedTask[]>,
) {
  return async (context: QueryFunctionContext<Key>) => {
    const fetched = await fetchTasks(context);
    const shown = context.client.getQueryData<ListedTask[]>(context.queryKey);
    return withNewerVersions(fetched, shown ?? [], "id", "version");
  };
}
