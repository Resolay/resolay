import { QueryClient } from "@tanstack/react-query";
import { expect, test, vi } from "vitest";
import { inTurn, keepingANewerShownTask } from "./task-writes.ts";

function heldWrite(log: string[]) {
  const release = Promise.withResolvers<void>();
  const write =
    <Result>(name: string, result: Result) =>
    async () => {
      log.push(`${name} started`);
      await release.promise;
      log.push(`${name} finished`);
      return result;
    };
  return { write, finish: release.resolve };
}

test("writes to one task run one at a time in the order they were asked for, and a failed write does not stop the next", async () => {
  const log: string[] = [];
  const { write, finish } = heldWrite(log);
  const first = inTurn("task-a", write("first", 1));
  const failed = inTurn("task-a", async () => {
    log.push("failed started");
    throw new Error("refused");
  });
  const third = inTurn("task-a", write("third", 3));
  await vi.waitFor(() => expect(log).toEqual(["first started"]));
  finish();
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
  const { write, finish } = heldWrite(log);
  const one = inTurn("task-b", write("b", "b"));
  const other = inTurn("task-c", write("c", "c"));
  await vi.waitFor(() => expect(log).toEqual(["b started", "c started"]));
  finish();
  await Promise.all([one, other]);
  expect(log.slice(0, 2)).toEqual(["b started", "c started"]);
});

test("a refetch that returns an older version of the shown task keeps the shown one, so the next edit sends the newer version; a newer or another task replaces it", async () => {
  const queryClient = new QueryClient();
  const queryKey = ["tasks", "ENG-7"];
  let answer = { id: "task-7", version: 7, title: "Pack the tent" };
  const refetch = () =>
    queryClient.fetchQuery({
      queryKey,
      queryFn: keepingANewerShownTask(async () => answer),
      staleTime: 0,
    });
  expect(await refetch()).toEqual(answer);

  const written = { id: "task-7", version: 8, title: "Pack both tents" };
  queryClient.setQueryData(queryKey, written);
  expect(await refetch()).toEqual(written);
  expect(queryClient.getQueryData(queryKey)).toEqual(written);

  answer = { id: "task-7", version: 9, title: "Pack three tents" };
  expect(await refetch()).toEqual(answer);

  answer = { id: "task-8", version: 1, title: "Another task" };
  expect(await refetch()).toEqual(answer);
});
