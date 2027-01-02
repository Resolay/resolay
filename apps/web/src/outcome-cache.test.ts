import {
  Initiative,
  type Outcome,
  type ProjectId,
  type ProjectKey,
  problemCatalog,
  problemType,
  type Task,
  type User,
} from "@resolay/schema";
import { ProblemError } from "@resolay/sdk";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import {
  captureSession,
  discardRefusedOutcome,
  meQuery,
  outcomeQuery,
  outcomesQuery,
  outcomeTasksQuery,
  projectsQuery,
  showSavedTask,
} from "./api.ts";
import { plansQuery, type ShownPlans } from "./initiatives.ts";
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
  const savedOnly = { ...project, teamsUnread: true };
  expect(client.getQueryData(detail.queryKey)).toEqual(savedOnly);
  expect(await client.fetchQuery(detail)).toEqual(savedOnly);
  await showSavedOutcome(client, session, project.id, earlier, vi.fn());
  expect(client.getQueryData(detail.queryKey)).toEqual(savedOnly);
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
      teamsUnread: true,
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
    teamsUnread: true,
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
  "a %s detail answer drops every cached list of that viewer",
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
    for (const key of lists) expect(client.getQueryData(key)).toBeUndefined();
    expect(client.getQueryData(otherList)).toEqual([wide]);
  },
);

test.each(["not-found", "forbidden"] as const)(
  "a %s detail answer drops the other cached projects of the teams it had",
  async (answer) => {
    const client = signedIn();
    client.setQueryData(detail.queryKey, narrow);
    const sameTeam = { ...sampleOutcome("Same team"), teams: [firstTeam] };
    const sameTeamKey = outcomeQuery(person.id, sameTeam.id).queryKey;
    client.setQueryData(sameTeamKey, sameTeam);
    for (const key of lists) client.setQueryData(key, [sameTeam]);
    answering(denied(answer));
    await expect(client.fetchQuery(detail)).rejects.toMatchObject({
      slug: answer,
    });
    for (const key of [...lists, sameTeamKey])
      expect(client.getQueryData(key)).toBeUndefined();
  },
);

test.each([
  ["a team of a project", (kept: Outcome) => [narrow, kept]],
  ["a whole project", (kept: Outcome) => [kept]],
])(
  "a list answer without %s drops the cached details",
  async (_, rowsAfter) => {
    const client = signedIn();
    const kept = { ...sampleOutcome("First only"), teams: [firstTeam] };
    const all = outcomesQuery(person.id);
    client.setQueryData(detail.queryKey, wide);
    client.setQueryData(all.queryKey, [wide, kept]);
    const rows = rowsAfter(kept);
    answering(
      Response.json({ data: [wide, kept], nextCursor: null }),
      Response.json({ data: rows, nextCursor: null }),
    );
    await client.fetchQuery(all);
    expect(client.getQueryData(detail.queryKey)).toEqual(wide);
    expect(await client.fetchQuery(all)).toEqual(rows);
    expect(client.getQueryData(all.queryKey)).toEqual(rows);
    expect(client.getQueryData(detail.queryKey)).toBeUndefined();
  },
);

test("a shown list is emptied and read again when a project in it lost a team", async () => {
  const client = signedIn();
  client.setQueryData(detail.queryKey, wide);
  const all = outcomesQuery(person.id);
  client.setQueryData(all.queryKey, [wide]);
  const observer = new QueryObserver(client, { ...all, refetchOnMount: false });
  const stop = observer.subscribe(() => {});
  const fresh = Promise.withResolvers<Response>();
  answering(Response.json(narrow), fresh.promise);
  await client.fetchQuery(detail);
  expect(observer.getCurrentResult().data).toBeUndefined();
  fresh.resolve(Response.json({ data: [narrow], nextCursor: null }));
  await vi.waitFor(() =>
    expect(observer.getCurrentResult().data).toEqual([narrow]),
  );
  stop();
});

function answeringById(answers: Record<string, Promise<Response>[]>) {
  vi.stubGlobal("location", new URL("https://example.test/"));
  const requests: Request[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    requests.push(request);
    const id = new URL(request.url).pathname.split("/").at(-1) ?? "";
    const answer = answers[id]?.shift();
    if (!answer) throw new Error(`No answer is left for ${request.url}`);
    return answer;
  });
  return requests;
}

const watching = (client: QueryClient, id: Outcome["id"]) =>
  new QueryObserver(client, { ...outcomeQuery(person.id, id), retry: false });

test("a cached project that was open when another one lost a team is confirmed by its next read", async () => {
  const client = signedIn();
  const other = { ...wide, ...sampleOutcome("Also shared"), teams: wide.teams };
  const otherNow = { ...other, teams: narrow.teams };
  client.setQueryData(detail.queryKey, wide);
  client.setQueryData(outcomeQuery(person.id, other.id).queryKey, other);
  const old = Promise.withResolvers<Response>();
  const requests = answeringById({
    [project.id]: [Promise.resolve(Response.json(narrow))],
    [other.id]: [old.promise, Promise.resolve(Response.json(otherNow))],
  });
  const observer = watching(client, other.id);
  const stop = observer.subscribe(() => {});
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  await client.fetchQuery(detail);
  await vi.waitFor(() =>
    expect(observer.getCurrentResult()).toMatchObject({
      data: otherNow,
      isSuccess: true,
      isFetchedAfterMount: true,
    }),
  );
  expect(requests[0]?.signal.aborted).toBe(true);
  stop();
});

const startingIn = ({ id, name }: Outcome) =>
  Initiative.parse({
    id: crypto.randomUUID(),
    homeOutcomeId: id,
    name,
    goal: "Goal",
    ownerId: crypto.randomUUID(),
    targetOn: "2031-03-31",
    ownerNeedsReassignment: false,
    withdrawn: false,
    etag: '"1"',
  });
const kept = startingIn(sampleOutcome("Kept"));
const refusedRow = startingIn(project);
const initiativePage = (...data: Initiative[]) =>
  Response.json({ data, nextCursor: null, etag: '"1"' });

function watchingInitiatives(client: QueryClient, cached: boolean) {
  const here = sampleOutcome("Here").id;
  const [own, linked] = ([undefined, "linked"] as const).map((filter) => {
    const query = plansQuery(person.id, "initiative", here, filter);
    if (cached || !filter)
      client.setQueryData<ShownPlans>(query.queryKey, {
        rows: filter ? [refusedRow, kept] : [],
        etag: '"1"',
      });
    return new QueryObserver(client, {
      ...query,
      retry: false,
      refetchOnMount: !cached && Boolean(filter),
    });
  });
  if (!own || !linked) throw new Error("Expected two lists");
  const shown: unknown[] = [];
  const stops = [
    own.subscribe(() => {}),
    linked.subscribe(({ data }) => shown.push(data?.rows)),
  ];
  return {
    rows: () => linked.getCurrentResult().data?.rows,
    shown,
    settled: () =>
      vi.waitFor(() =>
        expect(client.isFetching({ queryKey: ["initiatives"] })).toBe(0),
      ),
    stop: () => stops.forEach((stop) => void stop()),
  };
}

const initiativeReads = (requests: Request[]) =>
  requests.filter(({ url }) => url.includes("/initiatives?"));

test.each([
  ["answers", () => Promise.resolve(initiativePage(kept))],
  ["gets a 503", () => Promise.resolve(unavailable())],
  ["loses the network", () => Promise.reject(new TypeError("Failed to fetch"))],
])(
  "a refused project leaves the linked initiatives before their one read %s",
  async (_, answer) => {
    const client = signedIn();
    client.setQueryData(detail.queryKey, wide);
    const held = Promise.withResolvers<void>();
    const requests = answeringById({
      [project.id]: [Promise.resolve(denied("not-found"))],
      initiatives: [held.promise.then(answer)],
    });
    const initiatives = watchingInitiatives(client, true);
    await expect(client.fetchQuery(detail)).rejects.toBeInstanceOf(
      ProblemError,
    );
    expect(initiatives.rows()).toEqual([kept]);
    held.resolve();
    await initiatives.settled();
    expect(initiatives.rows()).toEqual([kept]);
    expect(initiativeReads(requests).map(({ url }) => url)).toEqual([
      expect.stringContaining("linked=true"),
    ]);
    initiatives.stop();
  },
);

test("a first read of the linked initiatives that began before a refusal cannot show its project", async () => {
  const client = signedIn();
  const old = Promise.withResolvers<Response>();
  const requests = answeringById({
    [project.id]: [Promise.resolve(denied("forbidden"))],
    initiatives: [old.promise, Promise.resolve(initiativePage(kept))],
  });
  const initiatives = watchingInitiatives(client, false);
  await vi.waitFor(() => expect(initiativeReads(requests)).toHaveLength(1));
  await expect(client.fetchQuery(detail)).rejects.toBeInstanceOf(ProblemError);
  old.resolve(initiativePage(refusedRow, kept));
  await initiatives.settled();
  expect(initiatives.rows()).toEqual([kept]);
  expect(initiatives.shown).not.toContainEqual([refusedRow, kept]);
  expect(initiativeReads(requests)).toHaveLength(2);
  initiatives.stop();
});

test("a project that leaves the list keeps its initiatives until their one read answers", async () => {
  const client = signedIn();
  const held = Promise.withResolvers<Response>();
  const requests = answeringById({
    outcomes: [Promise.resolve(Response.json({ data: [], nextCursor: null }))],
    initiatives: [held.promise],
  });
  const initiatives = watchingInitiatives(client, true);
  await client.fetchQuery(outcomesQuery(person.id));
  expect(initiatives.rows()).toEqual([refusedRow, kept]);
  held.resolve(initiativePage(kept));
  await initiatives.settled();
  expect(initiatives.rows()).toEqual([kept]);
  expect(initiativeReads(requests)).toHaveLength(1);
  initiatives.stop();
});

test("an open project keeps its data until the read that a list answer started ends", async () => {
  const client = signedIn();
  client.setQueryData(detail.queryKey, wide);
  const fresh = Promise.withResolvers<Response>();
  const requests = answeringById({
    outcomes: [
      Promise.resolve(Response.json({ data: [narrow], nextCursor: null })),
    ],
    [project.id]: [fresh.promise],
  });
  const observer = new QueryObserver(client, {
    ...detail,
    refetchOnMount: false,
  });
  const shown: unknown[] = [];
  const stop = observer.subscribe(({ data }) => shown.push(data));
  await client.fetchQuery(outcomesQuery(person.id));
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  fresh.resolve(Response.json(narrow));
  await vi.waitFor(() =>
    expect(observer.getCurrentResult().data).toEqual(narrow),
  );
  expect(shown).not.toContain(undefined);
  stop();
});

test("a first read that started before a team was lost cannot fill the cache", async () => {
  const client = signedIn();
  const hidden = { ...sampleOutcome("Second only"), teams: [secondTeam] };
  client.setQueryData(detail.queryKey, wide);
  const old = Promise.withResolvers<Response>();
  const requests = answeringById({
    [project.id]: [Promise.resolve(Response.json(narrow))],
    [hidden.id]: [old.promise, Promise.resolve(denied("not-found"))],
  });
  const observer = watching(client, hidden.id);
  const stop = observer.subscribe(() => {});
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  await client.fetchQuery(detail);
  old.resolve(Response.json(hidden));
  await vi.waitFor(() => expect(client.isFetching()).toBe(0));
  expect(observer.getCurrentResult()).toMatchObject({
    data: undefined,
    error: { status: 404 },
  });
  stop();
});

test("a detail answer without a team asks for the person's teams again", async () => {
  const client = signedIn();
  client.setQueryData(detail.queryKey, wide);
  client.setQueryData(projectsQuery.queryKey, []);
  answering(Response.json(narrow));
  await client.fetchQuery(detail);
  expect(client.getQueryState(projectsQuery.queryKey)?.isInvalidated).toBe(
    true,
  );
});

test("a saved name is shown at once after a detail read failed", async () => {
  const client = signedIn();
  answering(unavailable(), unavailable());
  await expect(client.fetchQuery(detail)).rejects.toBeDefined();
  const saving = showSavedOutcome(
    client,
    captureSession(client),
    project.id,
    { ...project, version: 3, name: "Renamed" },
    vi.fn(),
  );
  expect(client.getQueryData(detail.queryKey)?.name).toBe("Renamed");
  await saving;
  expect(client.getQueryState(detail.queryKey)?.status).toBe("error");
  expect(client.getQueryData(detail.queryKey)?.name).toBe("Renamed");
});

test.each(["not-found", "forbidden"] as const)(
  "a saved name stays out of the cache after a %s detail answer",
  async (answer) => {
    const client = signedIn();
    answering(denied(answer), unavailable());
    await expect(client.fetchQuery(detail)).rejects.toBeDefined();
    const saving = showSavedOutcome(
      client,
      captureSession(client),
      project.id,
      { ...project, version: 3, name: "Renamed" },
      vi.fn(),
    );
    const shownName = () => client.getQueryData(detail.queryKey)?.name;
    expect(shownName()).toBe(project.name);
    await saving;
    expect(shownName()).not.toBe("Renamed");
  },
);

test("the teams wait for a detail read after a team was added, also through later saves and failed reads", async () => {
  const client = signedIn();
  client.setQueryData(detail.queryKey, narrow);
  answering(unavailable(), unavailable());
  const session = captureSession(client);
  const teamsUnread = () =>
    client.getQueryData(detail.queryKey)?.teamsUnread ?? false;
  expect(teamsUnread()).toBe(false);
  await showSavedOutcome(client, session, project.id, wide, vi.fn());
  expect(teamsUnread()).toBe(true);
  const renamed = { ...wide, version: 3, name: "Renamed" };
  await showSavedOutcome(client, session, project.id, renamed, vi.fn());
  expect(teamsUnread()).toBe(true);
  answering(Response.json(renamed));
  expect(await client.fetchQuery(detail)).toEqual(renamed);
  expect(teamsUnread()).toBe(false);
});

const steps = [
  "a team is lost",
  "a detail read starts",
  "the detail answers",
  "a list read starts",
  "the list answers",
  "a save starts",
  "the save answers",
] as const;
type Step = (typeof steps)[number];

function ordersOf(left: readonly Step[]): Step[][] {
  if (!left.length) return [[]];
  return left.flatMap((step) => {
    const before = steps[steps.indexOf(step) - 1];
    return step.endsWith("answers") && before && left.includes(before)
      ? []
      : ordersOf(left.filter((each) => each !== step)).map((rest) => [
          step,
          ...rest,
        ]);
  });
}

test.each([
  ["answers", false],
  ["fails once", true],
])(
  "no order of a list read, a detail read and a save restores a lost team or offers old teams for editing when the detail read %s",
  async (_, failsOnce) => {
    const orders = ordersOf(steps);
    expect(orders).toHaveLength(630);
    for (const order of orders) {
      const at = (moment: string) => `${order.join(", ")}: ${moment}`;
      const addedTeam = {
        ...firstTeam,
        id: crypto.randomUUID() as ProjectId,
      };
      const second = { ...sampleOutcome("Second only"), teams: [secondTeam] };
      let stored = { ...project, teams: [firstTeam, secondTeam] };
      let lost = false;
      let failing = failsOnce;
      const seen = (outcome: Outcome) => ({
        ...outcome,
        teams: outcome.teams.filter(({ id }) => !lost || id !== secondTeam.id),
      });
      const client = signedIn();
      const secondKey = outcomeQuery(person.id, second.id).queryKey;
      client.setQueryData(detail.queryKey, stored);
      client.setQueryData(secondKey, second);
      for (const key of lists) client.setQueryData(key, [stored, second]);
      type Read = { list: boolean; fresh: boolean; answer: () => boolean };
      const open = new Set<Read>();
      vi.stubGlobal("location", new URL("https://example.test/"));
      vi.stubGlobal("fetch", (request: Request) => {
        const pending = Promise.withResolvers<Response>();
        const list = request.url.includes("/outcomes?");
        const body = list
          ? {
              data: [seen(stored), seen(second)].filter((o) => o.teams.length),
              nextCursor: null,
            }
          : seen(stored);
        const read = {
          list,
          fresh: lost,
          answer: () => {
            open.delete(read);
            const refused = !list && failing;
            failing &&= !refused;
            pending.resolve(refused ? unavailable() : Response.json(body));
            return !refused;
          },
        };
        open.add(read);
        request.signal.addEventListener("abort", () => {
          open.delete(read);
          pending.reject(request.signal.reason);
        });
        return pending.promise;
      });
      const observers = [detail, outcomesQuery(person.id)].map(
        (options) =>
          new QueryObserver<unknown>(client, {
            ...(options as object),
            queryKey: options.queryKey,
            refetchOnMount: false,
          }),
      );
      const stops = observers.map((observer) => observer.subscribe(() => {}));
      const settled = async () => {
        while (client.isFetching() !== open.size)
          await new Promise((resolve) => setTimeout(resolve));
      };
      let shrunk = false;
      let saved: Outcome | undefined;
      let saving: Promise<void> | undefined;
      const answer = async (list: boolean) => {
        const read = [...open].find((each) => each.list === list);
        if (read?.answer() && read.fresh) shrunk = true;
        await settled();
      };
      for (const step of order) {
        if (step === "a team is lost") lost = true;
        if (step === "a detail read starts")
          void observers[0]?.refetch({ cancelRefetch: false });
        if (step === "a list read starts")
          void observers[1]?.refetch({ cancelRefetch: false });
        if (step === "the detail answers") await answer(false);
        if (step === "the list answers") await answer(true);
        if (step === "a save starts") {
          stored = {
            ...stored,
            version: stored.version + 1,
            name: "Renamed",
            teams: [...stored.teams, addedTeam],
          };
          saved = seen(stored);
        }
        if (step === "the save answers")
          saving = showSavedOutcome(
            client,
            captureSession(client),
            project.id,
            saved,
            vi.fn(),
          );
        await settled();
        const shown = client.getQueryData(detail.queryKey);
        const cached = [
          ...(client.getQueryState(detail.queryKey)?.isInvalidated
            ? []
            : [shown]),
          client.getQueryData(secondKey),
          ...lists.flatMap((key) => client.getQueryData(key)),
        ].flatMap((outcome) => outcome?.teams.map(({ id }) => id) ?? []);
        if (shrunk) expect(cached, at(step)).not.toContain(secondTeam.id);
        if (saving && shown) {
          expect(shown.name, at(step)).toBe("Renamed");
          if (!shown.teams.some(({ id }) => id === addedTeam.id))
            expect(shown.teamsUnread, at(step)).toBe(true);
        }
      }
      const answerAll = async () => {
        while (open.size) await answer([...open][0]?.list ?? false);
      };
      await answerAll();
      await saving;
      failing = false;
      const last = client.fetchQuery(detail);
      await settled();
      await answerAll();
      expect(await last, at("a later read")).toEqual(seen(stored));
      for (const stop of stops) stop();
      client.clear();
    }
  },
  60_000,
);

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
