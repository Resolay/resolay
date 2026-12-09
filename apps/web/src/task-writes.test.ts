import { expect, test } from "vitest";
import { inTurn } from "./task-writes.ts";

function later<Result>(result: Result, log: string[], name: string) {
  return () =>
    new Promise<Result>((resolve) => {
      log.push(`${name} started`);
      setTimeout(() => {
        log.push(`${name} finished`);
        resolve(result);
      }, 10);
    });
}

test("writes to one task run one at a time in the order they were asked for, and a failed write does not stop the next", async () => {
  const log: string[] = [];
  const first = inTurn("task-a", later(1, log, "first"));
  const failed = inTurn("task-a", async () => {
    log.push("failed started");
    throw new Error("refused");
  });
  const third = inTurn("task-a", later(3, log, "third"));
  await expect(first).resolves.toBe(1);
  await expect(failed).rejects.toThrow("refused");
  await expect(third).resolves.toBe(3);
  expect(log).toEqual([
    "first started",
    "first finished",
    "failed started",
    "third started",
    "third finished",
  ]);
});

test("writes to different tasks do not wait for each other", async () => {
  const log: string[] = [];
  const one = inTurn("task-b", later("b", log, "b"));
  const other = inTurn("task-c", later("c", log, "c"));
  await Promise.all([one, other]);
  expect(log.slice(0, 2)).toEqual(["b started", "c started"]);
});
