export type OwnedInstance<Ready> = {
  ready: Promise<Ready>;
  stop: () => Promise<void>;
};

export function ownInstance<
  Started extends { stop: () => Promise<void> },
  Ready,
>(
  start: () => Promise<Started>,
  setUp: (instance: Started, stopping: AbortSignal) => Promise<Ready>,
): OwnedInstance<Ready> {
  const teardown = new AbortController();
  const started = start();
  const ready = started.then((instance) => {
    teardown.signal.throwIfAborted();
    return setUp(instance, teardown.signal);
  });
  ready.catch(() => {});

  async function stopOnceStarted() {
    teardown.abort(new Error("The instance is being stopped"));
    const instance = await started.catch(() => undefined);
    await instance?.stop();
  }

  let stopped: Promise<void> | undefined;
  return {
    ready,
    stop: () => {
      stopped ??= stopOnceStarted();
      return stopped;
    },
  };
}
