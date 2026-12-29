import type { ListedTask } from "@resolay/schema";
import type {
  QueryClient,
  QueryFunctionContext,
  QueryKey,
} from "@tanstack/react-query";

const queues = new Map<string, Promise<unknown>>();

export const taskWritesUnderWay = () => queues.size > 0;
export const taskBatches = new WeakMap<QueryClient, { pending: number }>();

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

export async function moveInOrder(
  tasks: ListedTask[],
  write: (task: ListedTask, recheck: boolean) => Promise<unknown>,
) {
  const selected = new Map(tasks.map((task) => [task.id, task]));
  const depthOf = ({ parentId }: ListedTask): number => {
    if (!parentId) return 0;
    const parent = selected.get(parentId);
    return 1 + (parent ? depthOf(parent) : 0);
  };
  const levels = Map.groupBy(tasks, depthOf);
  for (const [depth, level] of [...levels].sort(([a], [b]) => a - b))
    await Promise.all(level.map((task) => write(task, depth > 0)));
}

export function notChanged(
  tasks: readonly { id: string; identifier: string }[],
  changed: ReadonlySet<string>,
  reasons: ReadonlySet<string>,
) {
  const failed = tasks.filter(({ id }) => !changed.has(id));
  if (failed.length === 0) return null;
  const names = failed.map(({ identifier }) => identifier).join(", ");
  const summary = `${failed.length} of ${tasks.length} tasks not changed${failed.length > 3 ? "" : ` (${names})`}. `;
  return (tasks.length > 1 ? summary : "") + [...reasons].join(" ");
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
    const { client, queryKey } = context;
    const shown = client.getQueryData<ListedTask[]>(queryKey) ?? [];
    const plainKey = [...queryKey.slice(0, -1), undefined];
    const plain = client.getQueryData<ListedTask[]>(plainKey) ?? [];
    const currentRows =
      queryKey.at(-1) === "true"
        ? [...plain, ...shown].map((row) => ({
            ...row,
            lastHandoff: row.lastHandoff,
          }))
        : shown;
    return withNewerVersions(fetched, currentRows, "id", "version").map(
      (row, index) => {
        const current = fetched[index];
        if (row !== current && row.lastHandoff === undefined)
          delete row.lastHandoff;
        return !current || row === current
          ? row
          : {
              ...row,
              parentIdentifier:
                current.parentId === row.parentId
                  ? current.parentIdentifier
                  : undefined,
              childCounts: current.childCounts,
            };
      },
    );
  };
}
