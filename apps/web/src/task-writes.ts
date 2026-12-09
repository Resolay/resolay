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
