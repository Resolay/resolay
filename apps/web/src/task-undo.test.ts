import {
  ListedTask,
  problemMediaType,
  problemType,
  UpdateTask,
} from "@resolay/schema";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { apiFetch, meQuery } from "./api.ts";
import { undoOf, type Written } from "./task-undo.ts";

const id = (last: number) =>
  `01960000-0000-7000-8000-${String(last).padStart(12, "0")}`;
const taskOf = (number: number, values: object = {}) =>
  ListedTask.parse({
    id: id(number),
    identifier: `ENG-${number}`,
    projectId: id(100),
    number,
    title: "Mend the fence",
    description: "",
    statusId: id(101),
    priority: 0,
    assigneeId: null,
    delegateId: null,
    holderId: null,
    parentId: null,
    labelIds: [],
    dueOn: null,
    outcomeId: null,
    creatorId: id(102),
    isBlocked: false,
    childCounts: {
      triage: 0,
      backlog: 0,
      unstarted: 0,
      started: 0,
      completed: 0,
      canceled: 0,
    },
    pullRequestCount: 0,
    pullRequestState: null,
    pullRequestDraft: false,
    version: 1,
    createdAt: "2026-12-25T10:00:00.000Z",
    updatedAt: "2026-12-25T10:00:00.000Z",
    completedAt: null,
    canceledAt: null,
    archivedAt: null,
    ...values,
  });

const client = new QueryClient();
const signInAs = (person: number) =>
  client.setQueryData(meQuery.queryKey, { id: id(person) } as never);
let stored: Map<string, ListedTask>;
let writes: [string, unknown][];
let networkFails: string[];
let archiveState: (
  id: string,
  request: Request,
) => Response | Promise<Response>;

beforeEach(() => {
  signInAs(102);
  stored = new Map();
  writes = [];
  networkFails = [];
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("location", {
    href: "https://resolay.example.test/teams/ENG",
    pathname: "/teams/ENG",
  });
  vi.stubGlobal("fetch", async (request: Request) => {
    const [last, taskId = ""] = new URL(request.url).pathname
      .split("/")
      .reverse();
    if (last === "archive-state") return archiveState(taskId, request);
    if (last === "me") return Response.json({});
    const identifier = new URL(request.url).pathname.split("/").at(-1) ?? "";
    const task = stored.get(identifier);
    if (!task) throw new Error(`No task ${identifier}`);
    if (request.method === "GET") return Response.json(task);
    if (networkFails.includes(identifier))
      throw new TypeError("Failed to fetch");
    if (request.headers.get("if-match") !== `"${task.version}"`)
      return Response.json(
        {
          type: problemType("precondition-failed"),
          title: "Changed",
          status: 412,
          version: task.version,
        },
        { status: 412, headers: { "content-type": problemMediaType } },
      );
    const body = await request.json();
    writes.push([identifier, body]);
    const saved = { ...task, ...body, version: task.version + 1 };
    stored.set(identifier, saved);
    return Response.json({ task: saved, change: null });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function changed(before: ListedTask, values: object): Written {
  const saved = taskOf(before.number, { ...before, ...values, version: 2 });
  stored.set(saved.identifier, saved);
  return { before, saved };
}

async function steps(change: object, written: Written[]) {
  const undo = undoOf(
    client,
    UpdateTask.parse(change),
    Promise.resolve(written),
  );
  if (!undo) throw new Error("The change has no undo");
  await undo.settled;
  return undo;
}

test("each task gets its own old value back, and one that had the value already is left out", async () => {
  const undo = await steps(
    { priority: 1 },
    [2, 3, 1].map((priority, index) =>
      changed(taskOf(index + 1, { priority }), { priority: 1 }),
    ),
  );
  expect(undo.done).toBe("Changed priority of 2 tasks");
  await undo.request();
  expect(writes).toEqual([
    ["ENG-1", { priority: 2 }],
    ["ENG-2", { priority: 3 }],
  ]);
  expect(undo.problem).toBeNull();
});

test("a value that someone changed in the meantime stays and is counted, and a change of another field does not matter", async () => {
  const undo = await steps(
    { priority: 1 },
    [1, 2, 3].map((number) => changed(taskOf(number), { priority: 1 })),
  );
  const change = (identifier: string, values: object) =>
    stored.set(identifier, {
      ...(stored.get(identifier) as ListedTask),
      ...values,
      version: 3,
    });
  change("ENG-1", { priority: 4 });
  change("ENG-2", { title: "Mend the gate" });
  await undo.request();
  expect(undo.problem).toBe(
    "1 of 3 tasks not changed (ENG-1). Someone changed it in the meantime.",
  );
  expect([...stored.values()].map(({ priority }) => priority)).toEqual([
    4, 0, 0,
  ]);
});

test("a delegate that the change cleared comes back in the same write as the assignee, and one that it did not clear is not written", async () => {
  const [ada, bo, cy] = [id(201), id(202), id(203)];
  const cleared = changed(taskOf(1, { assigneeId: ada, delegateId: bo }), {
    assigneeId: bo,
    delegateId: null,
  });
  const kept = changed(taskOf(2, { assigneeId: ada, delegateId: cy }), {
    assigneeId: bo,
  });
  const undo = await steps({ assigneeId: bo }, [cleared, kept]);
  await undo.request();
  expect(writes).toEqual([
    ["ENG-1", { assigneeId: ada, delegateId: bo }],
    ["ENG-2", { assigneeId: ada }],
  ]);
});

test("undo of a delegation gives each task back to its earlier delegate without a note, and leaves one whose holder changed since", async () => {
  const [ada, bo, cy, agent] = [id(201), id(202), id(203), id(204)];
  const fromNone = changed(taskOf(1, { assigneeId: ada, delegateId: null }), {
    delegateId: agent,
  });
  const fromBo = changed(taskOf(2, { assigneeId: ada, delegateId: bo }), {
    delegateId: agent,
  });
  const already = changed(taskOf(3, { assigneeId: ada, delegateId: agent }), {
    delegateId: agent,
  });
  const moved = changed(taskOf(4, { assigneeId: ada, delegateId: null }), {
    delegateId: agent,
  });
  const redelegated = changed(
    taskOf(5, { assigneeId: ada, delegateId: null }),
    { delegateId: agent },
  );
  const undo = await steps(
    { delegateId: agent, handoffNote: "Run the checks" },
    [fromNone, fromBo, already, moved, redelegated],
  );
  expect(undo.done).toBe("Changed delegate of 4 tasks");
  stored.set(
    "ENG-4",
    taskOf(4, { assigneeId: ada, delegateId: cy, version: 3 }),
  );
  stored.set(
    "ENG-5",
    taskOf(5, { assigneeId: ada, delegateId: agent, version: 4 }),
  );
  await undo.request();
  expect(writes).toEqual([
    ["ENG-1", { delegateId: null }],
    ["ENG-2", { delegateId: bo }],
  ]);
  expect(undo.problem).toBe(
    "2 of 4 tasks not changed (ENG-4, ENG-5). Someone changed it in the meantime.",
  );
});

test("undo of a delegation that also made somebody the assignee takes both back, and is named after the delegate", async () => {
  const [ada, agent] = [id(201), id(204)];
  const undo = await steps({ assigneeId: ada, delegateId: agent }, [
    changed(taskOf(1), { assigneeId: ada, delegateId: agent }),
    changed(taskOf(2, { assigneeId: ada }), { delegateId: agent }),
  ]);
  expect(undo.done).toBe("Changed delegate of 2 tasks");
  await undo.request();
  expect(writes).toEqual([
    ["ENG-1", { assigneeId: null, delegateId: null }],
    ["ENG-2", { delegateId: null }],
  ]);
});

test("after a network failure the message says so, and a second try sends only what is left", async () => {
  const undo = await steps(
    { priority: 1 },
    [1, 2].map((number) => changed(taskOf(number), { priority: 1 })),
  );
  networkFails = ["ENG-2"];
  await expect(undo.request()).rejects.toThrow(
    /^1 of 2 tasks not changed \(ENG-2\)\. /,
  );
  networkFails = [];
  await apiFetch("/api/v1/me");
  await undo.request();
  expect(writes.map(([identifier]) => identifier)).toEqual(["ENG-1", "ENG-2"]);
  expect(undo.problem).toBeNull();
});

test("after someone else signed in nothing is sent", async () => {
  const undo = await steps({ priority: 1 }, [
    changed(taskOf(1), { priority: 1 }),
  ]);
  signInAs(103);
  await expect(undo.request()).rejects.toThrow("Not taken back. ");
  expect(writes).toEqual([]);
});

test("a refused change and one of another field leave nothing to take back", async () => {
  expect((await steps({ priority: 1 }, [])).waiting).toBe("refused");
  expect(
    undoOf(
      client,
      UpdateTask.parse({ title: "New title" }),
      Promise.resolve([]),
    ),
  ).toBeUndefined();
});

test("each task gets its own due date back while a newer date stays", async () => {
  const dueOn = "2027-02-01";
  const undo = await steps(
    { dueOn },
    ["2027-01-01", null, "2027-01-03"].map((old, index) =>
      changed(taskOf(index + 1, { dueOn: old }), { dueOn }),
    ),
  );
  const newer = taskOf(3, { dueOn: "2027-03-01", version: 3 });
  stored.set(newer.identifier, newer);
  await undo.request();
  expect([...stored.values()].map((task) => task.dueOn)).toEqual([
    "2027-01-01",
    null,
    newer.dueOn,
  ]);
  expect(undo.problem).toContain("ENG-3");
});

test("undo restores the labels removed by the change and removes the added labels, preserving a later addition", async () => {
  const [red, blue, green, added, later] = [201, 202, 203, 204, 205].map(id);
  const undo = await steps(
    { labelIds: [added] },
    [red, blue, green].map((previous, index) =>
      changed(taskOf(index + 1, { labelIds: [previous] }), {
        labelIds: [added],
      }),
    ),
  );
  const newer = taskOf(2, { labelIds: [added, later], version: 3 });
  stored.set(newer.identifier, newer);
  await undo.request();
  expect(
    [...stored.values()].map(({ labelIds }) => [...labelIds].sort()),
  ).toEqual([[red], [blue, later], [green]]);
  expect(undo.problem).toBeNull();
});

const refusal = (slug: "precondition-failed" | "not-found", status: number) =>
  Response.json(
    { type: problemType(slug), title: "Refused", status },
    { status, headers: { "content-type": problemMediaType } },
  );

async function archivedSteps(numbers: number[], asked: number) {
  const written = numbers.map((number) =>
    changed(taskOf(number), { archivedAt: "2026-12-26T10:00:00.000Z" }),
  );
  const undo = undoOf(client, "archivedAt", Promise.resolve(written), asked);
  if (!undo) throw new Error("The archive has no undo");
  await undo.settled;
  const restored = (taskId: string) => {
    const saved = written.find(({ before }) => before.id === taskId)?.saved;
    const task = { ...saved, archivedAt: null, version: 3 };
    return Response.json({ task, changed: true });
  };
  return { undo, restored };
}

test("undo of an archive sends the version after it, and counts a changed task and one of a lost team", async () => {
  const { undo, restored } = await archivedSteps([1, 2, 3], 4);
  expect(undo.done).toBe("Archived 3 of 4 tasks");
  const sent: unknown[] = [];
  archiveState = async (taskId, request) => {
    sent.push([request.headers.get("if-match"), await request.json()]);
    if (taskId === id(1)) return refusal("precondition-failed", 412);
    return taskId === id(2) ? refusal("not-found", 404) : restored(taskId);
  };
  await undo.request();
  expect(sent).toEqual(Array(3).fill(['"2"', { archived: false }]));
  expect([undo.done, undo.problem]).toEqual([
    "Restored 1 of 3",
    "2 changed or are unavailable.",
  ]);
  expect(undo.task.identifier).toBe("ENG-3");
});

test("a restore without an answer is sent once more with the same key, and so is the next try", async () => {
  const { undo, restored } = await archivedSteps([1], 1);
  expect(undo.done).toBe("Task archived · ENG-1");
  const sent: (string | null)[] = [];
  archiveState = (taskId, { headers }) => {
    sent.push(headers.get("idempotency-key"));
    if (sent.length <= 2) throw new TypeError("Failed to fetch");
    return restored(taskId);
  };
  await expect(undo.request()).rejects.toThrow(
    "The change could not be confirmed.",
  );
  expect(sent).toHaveLength(2);
  await apiFetch("/api/v1/me");
  await undo.request();
  expect(undo.problem).toBeNull();
  expect(sent).toHaveLength(3);
  expect(new Set(sent).size).toBe(1);
});

test("undo of one archive says so when someone changed the task in the meantime", async () => {
  const { undo } = await archivedSteps([1], 1);
  archiveState = async () => refusal("precondition-failed", 412);
  await undo.request();
  expect([undo.done, undo.problem]).toEqual([
    "Restored 0 of 1",
    "One changed or is unavailable.",
  ]);
});

test("undo of adding and removing a related task sends the inverse patch with the saved version", async () => {
  const task = taskOf(1);
  stored.set(task.identifier, task);
  const added = await steps({ related: ["ENG-2"] }, [
    { before: task, saved: task },
  ]);
  expect(added.done).toBe("Related ENG-1 and ENG-2");
  expect(added.onlineOnly).toBe(true);
  await added.request();
  expect(writes).toEqual([["ENG-1", { removeRelated: ["ENG-2"] }]]);
  expect(added.problem).toBeNull();

  writes = [];
  const latest = stored.get("ENG-1") as ListedTask;
  const removed = await steps({ removeRelated: ["ENG-2"] }, [
    { before: latest, saved: latest },
  ]);
  expect(removed.done).toBe("Removed relation to ENG-2");
  expect(removed.onlineOnly).toBe(true);
  await removed.request();
  expect(writes).toEqual([["ENG-1", { related: ["ENG-2"] }]]);
  expect(removed.problem).toBeNull();
});
