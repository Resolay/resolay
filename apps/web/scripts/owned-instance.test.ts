import { expect, test, vi } from "vitest";
import { ownInstance } from "../e2e/owned-instance.ts";

function fakeInstance() {
  return { stop: vi.fn(async () => {}) };
}

function neverAnswered(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  });
}

test("a setup that succeeds leaves the instance running until it is stopped", async () => {
  const instance = fakeInstance();
  const owned = ownInstance(
    async () => instance,
    async () => "one team",
  );
  await expect(owned.ready).resolves.toBe("one team");
  expect(instance.stop).not.toHaveBeenCalled();
  await owned.stop();
  expect(instance.stop).toHaveBeenCalledTimes(1);
});

test("a setup request that never answers and ignores the signal does not keep teardown from stopping the instance once", async () => {
  const instance = fakeInstance();
  const setUp = vi.fn(() => new Promise<never>(() => {}));
  const owned = ownInstance(async () => instance, setUp);
  await vi.waitFor(() => expect(setUp).toHaveBeenCalled());
  await Promise.all([owned.stop(), owned.stop()]);
  await owned.stop();
  expect(instance.stop).toHaveBeenCalledTimes(1);
});

test("teardown cancels a pending setup request before it stops the instance", async () => {
  const order: string[] = [];
  const setUp = vi.fn((_: unknown, stopping: AbortSignal) => {
    stopping.addEventListener("abort", () => order.push("setup cancelled"));
    return neverAnswered(stopping);
  });
  const owned = ownInstance(
    async () => ({
      stop: async () => {
        order.push("instance stopped");
      },
    }),
    setUp,
  );
  await vi.waitFor(() => expect(setUp).toHaveBeenCalled());
  await owned.stop();
  await expect(owned.ready).rejects.toThrow("The instance is being stopped");
  expect(order).toEqual(["setup cancelled", "instance stopped"]);
});

test("an instance that finishes starting after teardown began is stopped once and never set up", async () => {
  const instance = fakeInstance();
  const starting = Promise.withResolvers<typeof instance>();
  const setUp = vi.fn(async () => "one team");
  const owned = ownInstance(() => starting.promise, setUp);
  const stopped = owned.stop();
  expect(instance.stop).not.toHaveBeenCalled();
  starting.resolve(instance);
  await stopped;
  await expect(owned.ready).rejects.toThrow("The instance is being stopped");
  expect(setUp).not.toHaveBeenCalled();
  expect(instance.stop).toHaveBeenCalledTimes(1);
});

test("a setup that fails reports its own error, and teardown still stops the instance once", async () => {
  const instance = fakeInstance();
  const failure = new Error("Setup creates one team, not 2");
  const owned = ownInstance(
    async () => instance,
    async () => {
      throw failure;
    },
  );
  await expect(owned.ready).rejects.toBe(failure);
  await owned.stop();
  expect(instance.stop).toHaveBeenCalledTimes(1);
});

test("a start that fails reports its own error and leaves teardown nothing to stop", async () => {
  const failure = new Error("the server never became ready");
  const owned = ownInstance(
    async (): Promise<ReturnType<typeof fakeInstance>> => {
      throw failure;
    },
    async () => "one team",
  );
  await expect(owned.ready).rejects.toBe(failure);
  await expect(owned.stop()).resolves.toBeUndefined();
});
