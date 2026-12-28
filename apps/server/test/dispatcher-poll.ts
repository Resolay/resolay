import { setTimeout as startTimer } from "node:timers";
import { vi } from "vitest";
import { pollIntervalMs } from "../src/events/dispatcher.ts";

export function holdDispatcherPoll() {
  const pollWait = Promise.withResolvers<void>();
  const timers = vi.spyOn(globalThis, "setTimeout");
  timers.mockImplementation(((
    run: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay !== pollIntervalMs)
      return startTimer<unknown[]>(run, delay, ...args);
    pollWait.resolve();
    return startTimer(() => undefined, 0);
  }) as typeof setTimeout);
  return {
    waiting: pollWait.promise,
    [Symbol.dispose]: () => timers.mockRestore(),
  };
}
