import type { QueryFunctionContext, QueryKey } from "@tanstack/react-query";

const queues = new Map<string, Promise<unknown>>();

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

type VersionedTask = { id: string; version: number };

export function keepingANewerShownTask<
  Task extends VersionedTask,
  Key extends QueryKey,
>(
  fetchTask: (context: QueryFunctionContext<Key>) => Promise<Task>,
): (context: QueryFunctionContext<Key>) => Promise<Task> {
  return async (context) => {
    const fetched = await fetchTask(context);
    const shown = context.client.getQueryData<Task>(context.queryKey);
    return shown !== undefined &&
      shown.id === fetched.id &&
      shown.version > fetched.version
      ? shown
      : fetched;
  };
}
