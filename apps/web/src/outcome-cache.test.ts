import {
  type Outcome,
  type ProjectId,
  type ProjectKey,
  problemCatalog,
  problemType,
  type Task,
  type User,
} from "@resolay/schema";
import { ProblemError } from "@resolay/sdk";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import {
  captureSession,
  discardRefusedOutcome,
  meQuery,
  outcomeQuery,
  outcomesQuery,
  outcomeTasksQuery,
  showSavedTask,
} from "./api.ts";
import { refreshOutcomeAfterWrite, showSavedOutcome } from "./outcome-cache.ts";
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

function unavailable() {
  return new Response("Service unavailable", { status: 503 });
}

function answering(...answers: (Response | Promise<Response>)[]) {
  vi.stubGlobal("location", new URL("https://example.test/"));
  const fetch = vi.fn<(request: Request) => Promise<Response>>();
  for (const answer of answers)
    fetch.mockReturnValueOnce(Promise.resolve(answer));
  vi.stubGlobal("fetch", fetch);
  return fetch;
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
  leadTeamId: secondTeam.id,
  teams: [firstTeam, secondTeam],
  taskCounts: { ...project.taskCounts, backlog: 1, completed: 1 },
  progress: 0.5,
};
const narrow = {
  ...wide,
  leadTeamId: null,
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

test.each([
  ["another person", other],
  ["the same person", person],
])(
  "late edits, archives and removals cannot affect a new session of %s",
  async (_, next) => {
    const client = signedIn();
    const session = captureSession(client);
    const leave = vi.fn();
    client.clear();
    client.setQueryData(meQuery.queryKey, next);
    for (const saved of [
      project,
      { ...project, archivedAt: "2026-01-01T00:00:00Z" },
      undefined,
    ]) {
      await showSavedOutcome(client, session, project.id, saved, leave);
      await refreshOutcomeAfterWrite(client, session, project.id, leave);
    }
    expect(client.getQueriesData({ queryKey: ["outcomes"] })).toEqual([]);
    expect(leave).not.toHaveBeenCalled();
  },
);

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
  answering(denied("not-found"));
  await expect(client.fetchQuery(detail)).rejects.toMatchObject({
    status: 404,
  });
  expect(client.getQueryData(queryKey)).toBeUndefined();
});

function pendingListReads(client: QueryClient) {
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
  return { signals, settled: Promise.all(reads) };
}

const remaining = { ...project, id: "remaining" } as Outcome;

function seedLists(client: QueryClient) {
  for (const queryKey of lists)
    client.setQueryData(queryKey, [remaining, project]);
}

function expectForgotten(client: QueryClient) {
  for (const key of lists) {
    expect(client.getQueryData(key)).toEqual([remaining]);
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  }
  for (const key of [detail.queryKey, ...tasks])
    expect(client.getQueryState(key)).toBeUndefined();
}

test("an edit answered with no content forgets the project and leaves without waiting for a detail read", async () => {
  const client = signedIn();
  seedLists(client);
  const reads = pendingListReads(client);
  const fetch = answering(unavailable(), unavailable());
  const leave = vi.fn(() => expectForgotten(client));
  await showSavedOutcome(
    client,
    captureSession(client),
    project.id,
    undefined,
    leave,
  );
  expect(leave).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
  await reads.settled;
  expect(reads.signals).toHaveLength(lists.length);
  expect(reads.signals.every((signal) => signal.aborted)).toBe(true);
  expectForgotten(client);
});

test.each([
  ["not found", denied("not-found"), true],
  ["still visible", Response.json(project), false],
])(
  "a refused edit confirmed as %s by a detail read decides whether to leave",
  async (_, answer, leaves) => {
    const client = signedIn();
    seedLists(client);
    answering(answer);
    const leave = vi.fn();
    await refreshOutcomeAfterWrite(
      client,
      captureSession(client),
      project.id,
      leave,
    );
    expect(leave).toHaveBeenCalledTimes(leaves ? 1 : 0);
    if (leaves) expectForgotten(client);
    else expect(client.getQueryData(detail.queryKey)).toEqual(project);
  },
);

test("an older detail read finishing after a save and a lower version arriving later cannot undo it", async () => {
  const client = signedIn();
  client.setQueryData(detail.queryKey, earlier);
  const pending = Promise.withResolvers<Response>();
  const fetch = answering(pending.promise).mockImplementation(async () =>
    Response.json(earlier),
  );
  const read = client.fetchQuery(detail).catch(() => "canceled");
  const session = captureSession(client);
  await showSavedOutcome(client, session, project.id, project, vi.fn());
  expect(fetch.mock.calls[0]?.[0].signal.aborted).toBe(true);
  pending.resolve(Response.json(earlier));
  await read;
  expect(client.getQueryData(detail.queryKey)).toEqual(project);
  expect(await client.fetchQuery(detail)).toEqual(project);
  await showSavedOutcome(client, session, project.id, earlier, vi.fn());
  expect(client.getQueryData(detail.queryKey)).toEqual(project);
});

test.each(["the detail read", "the edit"])(
  "a delayed edit response cannot restore a team that a detail read hid when %s started first",
  async (startedFirst) => {
    const client = signedIn();
    client.setQueryData(detail.queryKey, { ...wide, version: 1 });
    const firstRead = Promise.withResolvers<Response>();
    const refresh = Promise.withResolvers<Response>();
    const fetch = answering(firstRead.promise, refresh.promise);
    const session = captureSession(client);
    let patch: PromiseWithResolvers<Outcome> | undefined;
    let read: Promise<Outcome> | undefined;
    const startRead = () => {
      read = client.fetchQuery(detail);
    };
    const startPatch = () => {
      patch = Promise.withResolvers<Outcome>();
    };
    if (startedFirst === "the detail read") {
      startRead();
      startPatch();
    } else {
      startPatch();
      startRead();
    }
    if (!read || !patch) throw new Error("Both requests started");
    const renamed = { ...wide, name: "Renamed" };
    firstRead.resolve(Response.json(narrow));
    expect(await read).toEqual(narrow);
    patch.resolve(renamed);
    const leave = vi.fn();
    const save = patch.promise.then((saved) =>
      showSavedOutcome(client, session, project.id, saved, leave),
    );
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(client.getQueryData(detail.queryKey)).toEqual({
      ...narrow,
      name: "Renamed",
    });
    refresh.resolve(Response.json({ ...narrow, name: "Renamed" }));
    await save;
    expect(client.getQueryData(detail.queryKey)).toEqual({
      ...narrow,
      name: "Renamed",
    });
    expect(leave).not.toHaveBeenCalled();
  },
);

test("an edit response with a newer version updates fields but keeps the teams, counts and lead team of the last detail read", async () => {
  const client = signedIn();
  client.setQueryData(detail.queryKey, narrow);
  const held = Promise.withResolvers<Response>();
  answering(held.promise);
  const saving = showSavedOutcome(
    client,
    captureSession(client),
    project.id,
    { ...wide, version: 3, state: "started" },
    vi.fn(),
  );
  expect(client.getQueryData(detail.queryKey)).toEqual({
    ...narrow,
    version: 3,
    state: "started",
  });
  held.resolve(Response.json({ ...narrow, version: 3, state: "started" }));
  await saving;
});

test("a denied detail stays denied through later failed reads until a read succeeds", async () => {
  const client = signedIn();
  answering(
    denied("not-found"),
    unavailable(),
    unavailable(),
    Response.json(project),
    unavailable(),
  );
  await expect(client.fetchQuery(detail)).rejects.toMatchObject({
    status: 404,
  });
  for (const key of tasks) expect(client.getQueryState(key)).toBeUndefined();
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(client.fetchQuery(detail)).rejects.toMatchObject({
      status: 404,
    });
    expect(client.getQueryState(detail.queryKey)?.error).toMatchObject({
      status: 404,
    });
  }
  expect(await client.fetchQuery(detail)).toEqual(project);
  await expect(client.fetchQuery(detail)).rejects.not.toMatchObject({
    status: 404,
  });
});

test.each(["narrowed", "not-found", "forbidden"] as const)(
  "a %s detail answer evicts the project from every cached list for that viewer",
  async (answer) => {
    const client = signedIn();
    const remaining = sampleOutcome("Remaining");
    for (const key of lists) client.setQueryData(key, [wide, remaining]);
    const otherList = outcomesQuery(other.id).queryKey;
    client.setQueryData(otherList, [wide]);
    answering(answer === "narrowed" ? Response.json(narrow) : denied(answer));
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

test("a detail answer without a team evicts every cached row of other projects in that team", async () => {
  const client = signedIn();
  client.setQueryData(detail.queryKey, wide);
  const onlySecond = {
    ...sampleOutcome("Second only"),
    teams: [secondTeam],
    progress: 1,
  };
  const onlyFirst = { ...sampleOutcome("First only"), teams: [firstTeam] };
  for (const key of lists)
    client.setQueryData(key, [narrow, onlySecond, onlyFirst]);
  answering(Response.json(narrow));
  expect(await client.fetchQuery(detail)).toEqual(narrow);
  for (const key of lists) {
    expect(client.getQueryData(key)).toEqual([narrow, onlyFirst]);
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  }
});

test("saving a linked task invalidates cached project detail and every list before navigation", () => {
  const client = signedIn();
  const task = { identifier: "ABC-1", outcomeId: project.id } as Task;
  showSavedTask(client, task, captureSession(client));
  for (const key of [detail.queryKey, ...lists])
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
});

test.each(["team-not-in-outcome", "outcome-archived"] as const)(
  "%s removes only the refused project from the submitting team's cached choices before a refresh",
  async (slug) => {
    const client = signedIn();
    const choices = outcomesQuery(person.id, firstTeam.key).queryKey;
    const elsewhere = outcomesQuery(person.id, secondTeam.key).queryKey;
    const kept = sampleOutcome("Still eligible");
    client.setQueryData(choices, [project, kept]);
    client.setQueryData(elsewhere, [project]);
    await discardRefusedOutcome(
      client,
      captureSession(client),
      firstTeam.key,
      project.id,
      new ProblemError({ type: problemType(slug), ...problemCatalog[slug] }),
    );
    expect(client.getQueryData(choices)).toEqual([kept]);
    expect(client.getQueryState(choices)?.isInvalidated).toBe(true);
    expect(client.getQueryData(elsewhere)).toEqual([project]);
    expect(client.getQueryState(elsewhere)?.isInvalidated).toBe(false);
  },
);
