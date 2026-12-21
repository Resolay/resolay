import {
  type Outcome,
  type ProjectId,
  type ProjectKey,
  problemType,
  type Task,
  type User,
} from "@resolay/schema";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import {
  captureSession,
  meQuery,
  outcomeQuery,
  outcomesQuery,
  outcomeTasksQuery,
  showSavedTask,
} from "./api.ts";
import { showSavedOutcome, startOutcomeRequest } from "./outcome-cache.ts";
import { sampleOutcome } from "./outcome-fixture.ts";

const person = { id: "person" } as User;
const other = { id: "other" } as User;
const project = { ...sampleOutcome("Shared"), version: 2 };
const earlier = { ...project, version: 1 };
const detail = outcomeQuery(person.id, project.id);
const lists = [
  outcomesQuery(person.id).queryKey,
  outcomesQuery(person.id, "ABC" as ProjectKey, "planned").queryKey,
  outcomesQuery(person.id, undefined, undefined, true).queryKey,
];
const team = "team" as ProjectId;
const tasks = [false, true].map(
  (archived) =>
    outcomeTasksQuery(person.id, project.id, [team], "priority", archived)
      .queryKey,
);

function signedIn() {
  const client = new QueryClient();
  const load = detail.queryFn;
  if (!load) throw new Error("Expected a project detail query function");
  client.setQueryDefaults(detail.queryKey, {
    retry: false,
    queryFn: (context) => load({ ...context, queryKey: detail.queryKey }),
  });
  client.setQueryData(meQuery.queryKey, person);
  client.setQueryData(detail.queryKey, project);
  for (const queryKey of lists) client.setQueryData(queryKey, [project]);
  for (const queryKey of tasks) client.setQueryData(queryKey, []);
  return client;
}

function denied(slug: "not-found" | "forbidden") {
  const status = slug === "not-found" ? 404 : 403;
  return Response.json(
    { type: problemType(slug), status, title: slug },
    { status, headers: { "content-type": "application/problem+json" } },
  );
}

const firstTeam = {
  id: crypto.randomUUID() as ProjectId,
  key: "ABC" as ProjectKey,
  name: "First team",
  taskCounts: { ...project.taskCounts, backlog: 1 },
  progress: 0,
};
const secondTeam = {
  id: crypto.randomUUID() as ProjectId,
  key: "DEF" as ProjectKey,
  name: "Second team",
  taskCounts: { ...project.taskCounts, completed: 1 },
  progress: 1,
};
const wide = {
  ...project,
  teams: [firstTeam, secondTeam],
  taskCounts: { ...project.taskCounts, backlog: 1, completed: 1 },
  progress: 0.5,
};
const narrow = {
  ...wide,
  teams: [firstTeam],
  taskCounts: firstTeam.taskCounts,
  progress: firstTeam.progress,
};

afterEach(() => vi.unstubAllGlobals());

test("project lists, details and tasks belong to one viewer and task reads follow the visible teams", () => {
  const client = signedIn();
  expect(client.getQueryData(outcomesQuery(other.id).queryKey)).toBeUndefined();
  expect(
    client.getQueryData(outcomeQuery(other.id, project.id).queryKey),
  ).toBeUndefined();
  for (const archived of [false, true]) {
    expect(
      client.getQueryData(
        outcomeTasksQuery(other.id, project.id, [team], "priority", archived)
          .queryKey,
      ),
    ).toBeUndefined();
    expect(
      client.getQueryData(
        outcomeTasksQuery(person.id, project.id, [], "priority", archived)
          .queryKey,
      ),
    ).toBeUndefined();
  }
});

test("late edits, archives and removals cannot affect a new session", async () => {
  const client = signedIn();
  const session = captureSession(client);
  const leave = vi.fn();
  client.clear();
  client.setQueryData(meQuery.queryKey, other);
  for (const next of [
    project,
    { ...project, archivedAt: "2026-01-01T00:00:00Z" },
    undefined,
  ]) {
    await showSavedOutcome(
      client,
      session,
      project.id,
      startOutcomeRequest(),
      next,
      leave,
    );
  }
  expect(client.getQueriesData({ queryKey: ["outcomes"] })).toEqual([]);
  expect(leave).not.toHaveBeenCalled();
});

test("a new session for the same person discards a response during cancellation", async () => {
  const client = signedIn();
  const applying = showSavedOutcome(
    client,
    captureSession(client),
    project.id,
    startOutcomeRequest(),
    project,
    vi.fn(),
  );
  client.clear();
  client.setQueryData(meQuery.queryKey, person);
  await applying;
  expect(client.getQueryData(detail.queryKey)).toBeUndefined();
});

test("a refused detail cannot turn a refused list back into visible cached rows", async () => {
  const client = signedIn();
  const queryKey = outcomesQuery(person.id, "HIDDEN" as ProjectKey).queryKey;
  client.setQueryData(queryKey, [project, sampleOutcome("Hidden")]);
  await expect(
    client.fetchQuery({
      queryKey,
      queryFn: async () => {
        throw new Error("Not found");
      },
    }),
  ).rejects.toThrow("Not found");
  vi.stubGlobal("location", new URL("https://example.test/"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => denied("not-found")),
  );
  await expect(client.fetchQuery(detail)).rejects.toMatchObject({
    status: 404,
  });
  expect(client.getQueryData(queryKey)).toBeUndefined();
});

test("a removal confirmed by detail cancels list reads and clears every list, detail and task variant before leaving", async () => {
  const client = signedIn();
  const remaining = { ...project, id: "remaining" } as Outcome;
  for (const queryKey of lists)
    client.setQueryData(queryKey, [remaining, project]);
  const signals: AbortSignal[] = [];
  const reads = lists.map((queryKey) =>
    client
      .fetchQuery({
        queryKey,
        queryFn: ({ signal }) => {
          signals.push(signal);
          return new Promise<never>(() => {});
        },
      })
      .catch(() => "canceled"),
  );
  const leave = vi.fn(() => {
    for (const key of lists) {
      expect(client.getQueryData(key)).toEqual([remaining]);
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    }
    for (const key of [detail.queryKey, ...tasks])
      expect(client.getQueryState(key)).toBeUndefined();
  });
  vi.stubGlobal("location", new URL("https://example.test/"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => denied("not-found")),
  );
  await showSavedOutcome(
    client,
    captureSession(client),
    project.id,
    startOutcomeRequest(),
    undefined,
    leave,
  );
  expect(leave).toHaveBeenCalledOnce();
  await Promise.all(reads);
  expect(signals).toHaveLength(reads.length);
  expect(signals.every((signal) => signal.aborted)).toBe(true);
});

test("an older detail read finishing after a save and a lower version arriving later cannot undo it", async () => {
  const client = signedIn();
  client.setQueryData(detail.queryKey, earlier);
  vi.stubGlobal("location", new URL("https://example.test/"));
  const pending = Promise.withResolvers<Response>();
  const fetch = vi
    .fn<(request: Request) => Promise<Response>>()
    .mockReturnValueOnce(pending.promise)
    .mockImplementation(async () => Response.json(earlier));
  vi.stubGlobal("fetch", fetch);
  const read = client.fetchQuery(detail).catch(() => "canceled");
  const session = captureSession(client);
  await showSavedOutcome(
    client,
    session,
    project.id,
    startOutcomeRequest(),
    project,
    vi.fn(),
  );
  expect(fetch.mock.calls[0]?.[0].signal.aborted).toBe(true);
  pending.resolve(Response.json(earlier));
  await read;
  expect(client.getQueryData(detail.queryKey)).toEqual(project);
  expect(await client.fetchQuery(detail)).toEqual(project);
  await showSavedOutcome(
    client,
    session,
    project.id,
    startOutcomeRequest(),
    earlier,
    vi.fn(),
  );
  expect(client.getQueryData(detail.queryKey)).toEqual(project);
});

test("a delayed equal-version edit cannot restore a team hidden by a detail read", async () => {
  const client = signedIn();
  client.setQueryData(detail.queryKey, {
    ...wide,
    name: "Original",
    version: 1,
  });
  vi.stubGlobal("location", new URL("https://example.test/"));
  const held = Promise.withResolvers<Response>();
  const fetch = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(Response.json(narrow))
    .mockReturnValueOnce(held.promise);
  vi.stubGlobal("fetch", fetch);
  const session = captureSession(client);
  const order = startOutcomeRequest();
  const patch = Promise.withResolvers<Outcome>();
  const leave = vi.fn();
  const save = patch.promise.then((next) =>
    showSavedOutcome(client, session, project.id, order, next, leave),
  );
  expect(await client.fetchQuery(detail)).toEqual(narrow);
  patch.resolve(wide);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(client.getQueryData(detail.queryKey)).toEqual(narrow);
  held.resolve(Response.json(narrow));
  await save;
  expect(client.getQueryData(detail.queryKey)).toEqual(narrow);
  expect(leave).not.toHaveBeenCalled();
});

test.each(["narrowed", "not-found", "forbidden"] as const)(
  "a %s detail answer evicts the project from every cached list for that viewer",
  async (answer) => {
    const client = signedIn();
    const remaining = sampleOutcome("Remaining");
    for (const key of lists) client.setQueryData(key, [wide, remaining]);
    const otherList = outcomesQuery(other.id).queryKey;
    client.setQueryData(otherList, [wide]);
    vi.stubGlobal("location", new URL("https://example.test/"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        answer === "narrowed" ? Response.json(narrow) : denied(answer),
      ),
    );
    if (answer === "narrowed") {
      expect(await client.fetchQuery(detail)).toEqual(narrow);
    } else {
      await expect(client.fetchQuery(detail)).rejects.toMatchObject({
        slug: answer,
      });
    }
    for (const key of lists) {
      expect(client.getQueryData(key)).toEqual([remaining]);
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    }
    expect(client.getQueryData(otherList)).toEqual([wide]);
  },
);

test("saving a linked task invalidates cached project detail and every list before navigation", () => {
  const client = signedIn();
  const task = { identifier: "ABC-1", outcomeId: project.id } as Task;
  showSavedTask(client, task, captureSession(client));
  for (const key of [detail.queryKey, ...lists])
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
});
