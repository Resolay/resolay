import type { Event, Task } from "@resolay/schema";
import { beforeAll, describe, expect, test } from "vitest";
import type { Credentials } from "./client.ts";
import { setUpWorkspace, type Workspace } from "./fixtures.ts";
import {
  eventsAfter,
  lastSeq,
  link,
  newTask,
  patchTask,
  person,
  projectWithStatuses,
  type TestProject,
  unlink,
} from "./task-fixtures.ts";

let workspace: Workspace;
let alice: Credentials;
let projects = 0;

beforeAll(async () => {
  workspace = await setUpWorkspace();
  alice = (await person(workspace, "alice")).credentials;
});

function project(): Promise<TestProject> {
  projects += 1;
  return projectWithStatuses(workspace, alice, `C${projects}`);
}

function tasksIn(projectId: string, count: number): Promise<Task[]> {
  return Promise.all(
    Array.from({ length: count }, (_, i) =>
      newTask(workspace, alice, { projectId, title: `Task ${i}` }),
    ),
  );
}

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomPairs(
  random: () => number,
  size: number,
  count: number,
): [number, number][] {
  const pairs: [number, number][] = [];
  while (pairs.length < count) {
    const from = Math.floor(random() * size);
    const to = Math.floor(random() * size);
    if (from !== to) pairs.push([from, to]);
  }
  return pairs;
}

async function tasksOnBlocksCycles(ids: readonly string[]): Promise<string[]> {
  const { rows } = await workspace.pool.query<{ origin: string }>(
    `WITH RECURSIVE walk(origin, at) AS (
       SELECT blocker_id, blocked_id FROM dependency WHERE blocker_id = ANY($1::uuid[])
       UNION
       SELECT walk.origin, dependency.blocked_id FROM walk JOIN dependency ON dependency.blocker_id = walk.at
     ) SELECT DISTINCT origin FROM walk WHERE origin = at`,
    [ids],
  );
  return rows.map((row) => row.origin);
}

async function tasksOnParentCycles(ids: readonly string[]): Promise<string[]> {
  const { rows } = await workspace.pool.query<{ origin: string }>(
    `WITH RECURSIVE up(origin, at) AS (
       SELECT id, parent_id FROM task WHERE id = ANY($1::uuid[]) AND parent_id IS NOT NULL
       UNION
       SELECT up.origin, task.parent_id FROM up JOIN task ON task.id = up.at WHERE task.parent_id IS NOT NULL
     ) SELECT DISTINCT origin FROM up WHERE origin = at`,
    [ids],
  );
  return rows.map((row) => row.origin);
}

function seqOf(
  events: readonly Event[],
  match: (event: Event) => boolean,
): number {
  const found = events.find(match);
  if (!found) throw new Error("The expected event is missing");
  return found.seq;
}

function unblockedCount(events: readonly Event[], taskId: string): number {
  return events.filter(
    (event) => event.type === "task.unblocked" && event.taskId === taskId,
  ).length;
}

describe("graph writes under concurrency", () => {
  test("40 edges added at once among 12 tasks never close a cycle, in each of 20 trials", {
    timeout: 120_000,
  }, async () => {
    const random = seeded(2026);
    for (let trial = 0; trial < 20; trial += 1) {
      const { id } = await project();
      const tasks = await tasksIn(id, 12);
      const answers = await Promise.all(
        randomPairs(random, tasks.length, 40).map(([blocker, blocked]) =>
          link(
            workspace,
            alice,
            (tasks[blocked] as Task).id,
            (tasks[blocker] as Task).id,
          ),
        ),
      );
      expect(
        await tasksOnBlocksCycles(tasks.map((row) => row.id)),
        `trial ${trial}`,
      ).toEqual([]);
      expect(answers.map((sent) => sent.status)).toSatisfy(
        (statuses: number[]) =>
          statuses.every((status) => [200, 201, 409].includes(status)),
      );
    }
  });

  test("40 parent changes at once among 12 tasks never make a task its own ancestor, in each of 20 trials", {
    timeout: 120_000,
  }, async () => {
    const random = seeded(1205);
    for (let trial = 0; trial < 20; trial += 1) {
      const { id } = await project();
      const tasks = await tasksIn(id, 12);
      const answers = await Promise.all(
        randomPairs(random, tasks.length, 40).map(([child, parent]) =>
          patchTask(workspace, alice, (tasks[child] as Task).id, {
            parentId: (tasks[parent] as Task).id,
          }),
        ),
      );
      expect(
        await tasksOnParentCycles(tasks.map((row) => row.id)),
        `trial ${trial}`,
      ).toEqual([]);
      expect(answers.map((sent) => sent.status)).toSatisfy(
        (statuses: number[]) =>
          statuses.every((status) => [200, 409].includes(status)),
      );
    }
  });

  test("two blockers of one task resolving at once send exactly one task.unblocked, in each of 20 rounds", {
    timeout: 120_000,
  }, async () => {
    const { id, statuses } = await project();
    for (let round = 0; round < 20; round += 1) {
      const [first, second, waiting] = (await tasksIn(id, 3)) as [
        Task,
        Task,
        Task,
      ];
      expect((await link(workspace, alice, waiting.id, first.id)).status).toBe(
        201,
      );
      expect((await link(workspace, alice, waiting.id, second.id)).status).toBe(
        201,
      );
      const from = await lastSeq(workspace);
      await Promise.all(
        [first, second].map((blocker) =>
          patchTask(workspace, alice, blocker.id, {
            statusId: statuses.done,
          }),
        ),
      );
      const events = await eventsAfter(workspace, from, "task.*", alice);
      expect(unblockedCount(events, waiting.id), `round ${round}`).toBe(1);
    }
  });

  test("an edge added while its blocker resolves leaves no owed task.unblocked unsent, in each of 20 rounds", {
    timeout: 120_000,
  }, async () => {
    const { id, statuses } = await project();
    for (let round = 0; round < 20; round += 1) {
      const [blocker, waiting] = (await tasksIn(id, 2)) as [Task, Task];
      const from = await lastSeq(workspace);
      await inTurn(
        round,
        () => link(workspace, alice, waiting.id, blocker.id),
        () => resolve(blocker, statuses.done),
      );
      const events = await eventsAfter(
        workspace,
        from,
        "task.*,dependency.*",
        alice,
      );
      const { edge, resolved } = commitOrder(events, blocker, waiting);
      expect(
        unblockedCount(events, waiting.id),
        `round ${round}: the edge committed ${edge < resolved ? "before" : "after"} the blocker resolved`,
      ).toBe(edge < resolved ? 1 : 0);
    }
  });

  test("an edge deleted while the other blocker resolves leaves no owed task.unblocked unsent, in each of 20 rounds", {
    timeout: 120_000,
  }, async () => {
    const { id, statuses } = await project();
    for (let round = 0; round < 20; round += 1) {
      const [removed, resolving, waiting] = (await tasksIn(id, 3)) as [
        Task,
        Task,
        Task,
      ];
      for (const blocker of [removed, resolving]) {
        expect(
          (await link(workspace, alice, waiting.id, blocker.id)).status,
        ).toBe(201);
      }
      const from = await lastSeq(workspace);
      await inTurn(
        round,
        () => unlink(workspace, alice, waiting.id, removed.id),
        () => resolve(resolving, statuses.done),
      );
      const events = await eventsAfter(
        workspace,
        from,
        "task.*,dependency.*",
        alice,
      );
      expect(unblockedCount(events, waiting.id), `round ${round}`).toBe(1);
    }
  });

  test("a new blocker's edge added while the old blocker resolves never sends a false task.unblocked, in each of 20 rounds", {
    timeout: 120_000,
  }, async () => {
    const { id, statuses } = await project();
    for (let round = 0; round < 20; round += 1) {
      const [blocker, newcomer, waiting] = (await tasksIn(id, 3)) as [
        Task,
        Task,
        Task,
      ];
      expect(
        (await link(workspace, alice, waiting.id, blocker.id)).status,
      ).toBe(201);
      const from = await lastSeq(workspace);
      await inTurn(
        round,
        () => link(workspace, alice, waiting.id, newcomer.id),
        () => resolve(blocker, statuses.done),
      );
      const events = await eventsAfter(
        workspace,
        from,
        "task.*,dependency.*",
        alice,
      );
      const { edge, resolved } = commitOrder(events, blocker, waiting);
      expect(
        unblockedCount(events, waiting.id),
        `round ${round}: the new edge committed ${edge < resolved ? "before" : "after"} the old blocker resolved`,
      ).toBe(resolved < edge ? 1 : 0);
    }
  });
});

function resolve(blocker: Task, statusId: string) {
  return patchTask(workspace, alice, blocker.id, { statusId });
}

function inTurn<First, Second>(
  round: number,
  first: () => Promise<First>,
  second: () => Promise<Second>,
): Promise<unknown> {
  return round % 2 === 0
    ? Promise.all([first(), second()])
    : Promise.all([second(), first()]);
}

function commitOrder(
  events: readonly Event[],
  blocker: Task,
  edgeTo: Task,
): { edge: number; resolved: number } {
  return {
    edge: seqOf(
      events,
      (event) =>
        event.type === "dependency.created" && event.taskId === edgeTo.id,
    ),
    resolved: seqOf(
      events,
      (event) => event.type === "task.updated" && event.taskId === blocker.id,
    ),
  };
}
