import {
  ListedTask,
  type OutcomeId,
  type ProjectKey,
  SavedView,
  type User,
  ViewPreferences,
} from "@resolay/schema";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import {
  captureSession,
  meQuery,
  myTasksQuery,
  outcomeTasksQuery,
  projectTasksQuery,
  showSavedTask,
  timelineQuery,
  viewPreferencesQuery,
  viewTasksQuery,
} from "./api.ts";
import { displayViews } from "./display-options.ts";
import { savedAnswerHeader } from "./offline.ts";
import { undoOf } from "./task-undo.ts";

const person = { id: "person" } as User;
const at = "2026-01-01T00:00:00.000Z";

function task(version: number, title: string, id = "01"): ListedTask {
  return ListedTask.parse({
    id: `0190f6a0-0000-7000-8000-0000000007${id}`,
    identifier: `ENG-${Number(id)}`,
    projectId: "0190f6a0-0000-7000-8000-000000000100",
    outcomeId: null,
    number: Number(id),
    title,
    description: "",
    statusId: "0190f6a0-0000-7000-8000-000000000200",
    priority: 0,
    assigneeId: null,
    delegateId: null,
    parentId: null,
    labelIds: [],
    dueOn: null,
    holderId: null,
    creatorId: "0190f6a0-0000-7000-8000-000000000300",
    isBlocked: false,
    childCounts: {
      triage: 0,
      backlog: 0,
      unstarted: 0,
      started: 0,
      completed: 0,
      canceled: 0,
    },
    version,
    createdAt: at,
    updatedAt: at,
    completedAt: null,
    canceledAt: null,
    archivedAt: null,
  });
}

function record(
  type: "user" | "workspace",
  second: number,
  taskGrouping: "priority" | "none",
): ViewPreferences {
  const savedAt = `2026-01-01T00:00:0${second}.000Z`;
  return ViewPreferences.parse({
    id: crypto.randomUUID(),
    type,
    viewType: "myTasks",
    projectId: null,
    preferences: { taskGrouping },
    createdAt: savedAt,
    updatedAt: savedAt,
  });
}

function signedIn() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  client.setQueryData(meQuery.queryKey, person);
  return client;
}

function answers(body: object, from: "the server" | "the worker") {
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("location", { href: "https://resolay.example.test/" });
  vi.stubGlobal("fetch", async () =>
    Response.json(body, {
      headers: from === "the worker" ? { [savedAnswerHeader]: "server" } : {},
    }),
  );
}

function answersLater(body: object) {
  answers(body, "the server");
  let answer = () => {};
  const answered = new Promise<Response>((resolve) => {
    answer = () => resolve(Response.json(body));
  });
  vi.stubGlobal("fetch", () => answered);
  return () => answer();
}

const listed = (...data: ListedTask[]) => ({ data, nextCursor: null });

test("assignment, Undo, and a late list leave the old hand-off behind", async () => {
  const client = signedIn();
  const plain = projectTasksQuery("ENG" as ProjectKey, "priority");
  const enriched = projectTasksQuery("ENG" as ProjectKey, "priority", true);
  const before = task(1, "Review");
  const lastHandoff = {
    at,
    actorId: before.creatorId,
    text: "Review this version",
  };
  const saved = { ...task(2, "Review"), assigneeId: before.creatorId };
  client.setQueryData(plain.queryKey, [before]);
  client.setQueryData(enriched.queryKey, [{ ...before, lastHandoff }]);
  const answer = answersLater(listed({ ...before, lastHandoff }));
  const reading = client.fetchQuery(enriched);
  showSavedTask(client, saved, captureSession(client), before);
  expect(client.getQueryData(enriched.queryKey)?.[0]).not.toHaveProperty(
    "lastHandoff",
  );
  client.setQueryData(enriched.queryKey, [
    {
      ...saved,
      lastHandoff: { ...lastHandoff, text: "Review the new version" },
    },
  ]);
  const undo = undoOf(
    client,
    { assigneeId: saved.assigneeId },
    Promise.resolve([{ before, saved }]),
  );
  answers({ task: task(3, "Review"), change: null }, "the server");
  await undo?.request();
  expect(client.getQueryData(enriched.queryKey)?.[0]?.version).toBe(3);
  expect(client.getQueryData(enriched.queryKey)?.[0]).not.toHaveProperty(
    "lastHandoff",
  );
  answer();
  const [row] = await reading;
  expect(row).toMatchObject({ version: 3, assigneeId: before.assigneeId });
  expect(row).not.toHaveProperty("lastHandoff");
});

test("the first enriched answer cannot replace a write in the plain list", async () => {
  const client = signedIn();
  const plain = projectTasksQuery("ENG" as ProjectKey, "priority");
  const enriched = projectTasksQuery("ENG" as ProjectKey, "priority", true);
  const before = task(1, "Review");
  client.setQueryData(plain.queryKey, [before]);
  const answer = answersLater(
    listed({
      ...before,
      lastHandoff: { at, actorId: before.creatorId, text: "Old note" },
    }),
  );
  const reading = client.fetchQuery(enriched);
  showSavedTask(
    client,
    { ...task(2, "Review"), delegateId: before.creatorId },
    captureSession(client),
  );
  answer();
  const [row] = await reading;
  expect(row).toMatchObject({ version: 2, delegateId: before.creatorId });
  expect(row).not.toHaveProperty("lastHandoff");
});

test("a saved view keeps its rows pending a hand-off line read", async () => {
  const client = signedIn();
  const before = task(1, "Review");
  const view = SavedView.parse({
    id: crypto.randomUUID(),
    teamId: before.projectId,
    ownerId: before.creatorId,
    name: "Review",
    shared: false,
    viewType: "allTasks",
    filter: [],
    display: {},
    timeZone: "UTC",
    missing: [],
    version: 1,
    createdAt: at,
    updatedAt: at,
    updatedById: before.creatorId,
  });
  const plain = viewTasksQuery(view, "2026-01-01");
  client.setQueryData(plain.queryKey, [before]);
  const withHandoff = {
    ...view,
    display: { ...view.display, fieldLastHandoff: true },
  };
  const enriched = viewTasksQuery(withHandoff, "2026-01-01");
  const observer = new QueryObserver(client, plain);
  const listedView = {
    ...listed(before),
    view: { id: view.id, version: view.version },
  };
  const answer = answersLater(listedView);
  const stop = observer.subscribe(() => {});
  try {
    observer.setOptions(enriched);
    expect(observer.getCurrentResult()).toMatchObject({
      data: [before],
      isPlaceholderData: true,
    });
    observer.setOptions(
      viewTasksQuery(
        { ...withHandoff, id: crypto.randomUUID() as typeof view.id },
        "2026-01-01",
      ),
    );
    expect(observer.getCurrentResult().data).toBeUndefined();
  } finally {
    stop();
    answer();
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const lists = [
  {
    list: "My tasks",
    query: myTasksQuery("subscribed", displayViews.myTasks.builtIn),
  },
  {
    list: "a team's list",
    query: projectTasksQuery("ENG" as ProjectKey, "priority"),
  },
  {
    list: "a Project's list",
    query: outcomeTasksQuery(person.id, "outcome" as OutcomeId, []),
  },
];

for (const { list, query } of lists) {
  const read = (client: QueryClient) =>
    client.fetchQuery({
      queryKey: query.queryKey,
      queryFn: query.queryFn as () => Promise<ListedTask[]>,
    });

  test(`${list} shows a saved task at once and keeps it when an older answer follows, until a newer one arrives`, async () => {
    const client = signedIn();
    const other = task(1, "Another task", "02");
    answers(listed(task(1, "Before"), other), "the server");
    await read(client);

    const saved = task(2, "Saved");
    showSavedTask(client, saved, captureSession(client));
    expect(client.getQueryData(query.queryKey)).toEqual([saved, other]);

    answers(listed(task(1, "Before"), other), "the worker");
    expect(await read(client)).toEqual([saved, other]);

    const newer = task(3, "Changed elsewhere");
    answers(listed(newer, other), "the server");
    expect(await read(client)).toEqual([newer, other]);
  });

  test(`${list} keeps a saved task when a read that started before the save ends after it, or is cancelled`, async () => {
    const client = signedIn();
    answers(listed(task(1, "Before")), "the server");
    await read(client);
    const answerTheRead = answersLater(listed(task(1, "Before")));
    const ended = read(client);
    const saved = task(2, "Saved");
    showSavedTask(client, saved, captureSession(client));
    answerTheRead();
    expect(await ended).toEqual([saved]);

    answersLater(listed(task(2, "Saved")));
    const cancelled = read(client).catch(() => {});
    const savedAgain = task(3, "Saved again");
    showSavedTask(client, savedAgain, captureSession(client));
    await client.cancelQueries({ queryKey: query.queryKey });
    await cancelled;
    expect(client.getQueryData(query.queryKey)).toEqual([savedAgain]);
  });

  test(`${list} drops a saved task that an answer no longer contains`, async () => {
    const client = signedIn();
    answers(listed(task(1, "Before")), "the server");
    await read(client);
    showSavedTask(client, task(2, "Saved"), captureSession(client));
    answers(listed(), "the server");
    expect(await read(client)).toEqual([]);
  });
}

test("a person's save hides the old relationships until an in-flight list supplies readable counts", async () => {
  const client = signedIn();
  const query = projectTasksQuery("ENG" as ProjectKey, "priority");
  const before = ListedTask.parse({
    ...task(1, "Before"),
    parentId: task(1, "Parent", "02").id,
    parentIdentifier: "ENG-2",
  });
  answers(listed(before), "the server");
  await client.fetchQuery(query);
  const answer = answersLater(listed(before));
  const reading = client.fetchQuery(query);
  const saved = {
    ...task(2, "Saved"),
    parentId: before.parentId,
    childCounts: { ...before.childCounts, unstarted: 3 },
  };
  showSavedTask(client, saved, captureSession(client));
  expect(
    client.getQueryData(query.queryKey)?.[0]?.parentIdentifier,
  ).toBeUndefined();
  answer();
  expect(await reading).toEqual([
    { ...before, title: saved.title, version: saved.version },
  ]);
});

test("a reordered list keeps a newer parent choice and takes counts from the returned row", async () => {
  const client = signedIn();
  const query = projectTasksQuery("ENG" as ProjectKey, "priority");
  const other = task(1, "Another task", "02");
  const older = ListedTask.parse({
    ...task(1, "Before"),
    parentId: task(1, "Previous parent", "03").id,
    parentIdentifier: "ENG-3",
    childCounts: { ...other.childCounts, completed: 1 },
  });
  const moved = ListedTask.parse({
    ...older,
    version: 2,
    parentId: task(1, "Current parent", "04").id,
    parentIdentifier: "ENG-4",
  });
  answers(listed(moved, other), "the server");
  await client.fetchQuery(query);

  const refreshed = {
    ...older,
    childCounts: { ...older.childCounts, completed: 0 },
  };
  answers(listed(other, refreshed), "the server");
  expect(await client.fetchQuery(query)).toEqual([
    other,
    {
      ...moved,
      parentIdentifier: undefined,
      childCounts: refreshed.childCounts,
    },
  ]);
});

test("a saved task changes neither a newer row nor when its list is read again, and keeps the time of the person's activity", () => {
  const client = signedIn();
  const activity = { myActivityAt: at };
  const [stale, newer] = lists.map(({ query }) => query.queryKey);
  if (!stale || !newer) throw new Error("Expected two lists");
  client.setQueryData(stale, [{ ...task(1, "Before"), ...activity }], {
    updatedAt: 1,
  });
  void client.invalidateQueries({ queryKey: stale });
  client.setQueryData(newer, [task(3, "Newer")]);

  showSavedTask(client, task(2, "Saved"), captureSession(client));
  expect(client.getQueryState(stale)).toMatchObject({
    data: [{ ...task(2, "Saved"), ...activity }],
    dataUpdatedAt: 1,
    isInvalidated: true,
  });
  expect(client.getQueryData(newer)).toEqual([task(3, "Newer")]);
});

test("a saved task leaves cached arrays without the task untouched", () => {
  const client = signedIn();
  const { queryKey } = timelineQuery("ENG-1");
  client.setQueryData(queryKey, { data: [] });
  const before = client.getQueryState(queryKey);
  showSavedTask(client, task(2, "Saved"), captureSession(client));
  expect(client.getQueryState(queryKey)).toBe(before);
});

const mine = record("user", 1, "priority");
const saved = record("user", 2, "none");
const newest = record("user", 3, "priority");
const shared = record("workspace", 1, "priority");

test.each([
  {
    name: "an older record from the worker does not replace a saved one",
    shown: [shared, saved],
    answer: [shared, mine],
    from: "the worker",
    result: [shared, saved],
  },
  {
    name: "an answer from the worker without a record does not remove a saved one",
    shown: [saved],
    answer: [],
    from: "the worker",
    result: [saved],
  },
  {
    name: "an answer from the worker does not bring a deleted record back",
    shown: [shared],
    answer: [shared, mine],
    from: "the worker",
    result: [shared],
  },
  {
    name: "a newer record from the worker replaces the shown one",
    shown: [saved],
    answer: [newest],
    from: "the worker",
    result: [newest],
  },
  {
    name: "an older record from the server does not replace a saved one",
    shown: [saved],
    answer: [mine],
    from: "the server",
    result: [saved],
  },
  {
    name: "an answer from the server removes a record deleted elsewhere and adds one saved elsewhere",
    shown: [saved],
    answer: [shared],
    from: "the server",
    result: [shared],
  },
  {
    name: "the first answer from the worker is shown as it is",
    shown: undefined,
    answer: [shared, mine],
    from: "the worker",
    result: [shared, mine],
  },
] as const)("display settings: $name", async (step) => {
  const client = signedIn();
  const query = viewPreferencesQuery({ viewType: "myTasks" });
  if (step.shown) client.setQueryData(query.queryKey, [...step.shown]);
  answers({ data: step.answer }, step.from);
  expect(await client.fetchQuery(query)).toEqual(step.result);
});
