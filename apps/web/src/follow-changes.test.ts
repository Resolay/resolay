import type { Project, ProjectKey, TaskSort } from "@resolay/schema";
import {
  environmentManager,
  focusManager,
  onlineManager,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  apiFetch,
  myTasksQuery,
  projectsQuery,
  projectTasksQuery,
} from "./api.ts";
import { displayViews } from "./display-options.ts";
import { changesQuery } from "./follow-changes.ts";
import type { MyTasksView } from "./my-tasks.ts";
import { inTurn } from "./task-writes.ts";

const asInTheApp = {
  defaultOptions: { queries: { staleTime: 30_000, networkMode: "always" } },
} as const;
const browser = { onLine: true };
let overlay: string;
let log: { lastSeq: number };
let page: { href: string; origin: string; pathname: string };
let answer: ((signal: AbortSignal) => Response | Promise<Response>) | null;
let asked: string[];
let client: QueryClient;
let stop: () => void;

beforeEach(() => {
  environmentManager.setIsServer(() => false);
  vi.useFakeTimers();
  browser.onLine = true;
  overlay = "";
  log = { lastSeq: 7 };
  page = {
    href: "https://resolay.example.test/",
    origin: "https://resolay.example.test",
    pathname: "/my-tasks/assigned",
  };
  answer = null;
  asked = [];
  vi.stubGlobal("navigator", browser);
  vi.stubGlobal("location", page);
  vi.stubGlobal("document", {
    querySelector: (selector: string) =>
      overlay !== "" && selector.includes(overlay) ? {} : null,
  });
  vi.stubGlobal("fetch", async ({ url, signal }: Request) => {
    const after = new URL(url).searchParams.get("after") ?? "";
    asked.push(after);
    if (answer) return answer(signal);
    return Response.json({ data: [], ...log, changed: +after < log.lastSeq });
  });
  focusManager.setFocused(true);
  onlineManager.setOnline(true);
  client = new QueryClient(asInTheApp);
  client.mount();
  stop = () => {};
});

afterEach(() => {
  stop();
  client.clear();
  client.unmount();
  vi.useRealTimers();
  focusManager.setFocused(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const start = String(Number.MAX_SAFE_INTEGER);
const unavailable = () => Response.json({}, { status: 503 });
const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);

async function follow() {
  stop = new QueryObserver(client, changesQuery).subscribe(() => {});
  await pass(0);
}

async function followAndSettle() {
  await follow();
  await pass(5);
  asked = [];
}

function shown(
  subject: string,
  read = vi.fn(
    async (): Promise<unknown> => (subject === "projects" ? [] : "read"),
  ),
  queryKey: readonly unknown[] = [subject],
) {
  const leave = new QueryObserver(client, {
    queryKey,
    queryFn: read,
    staleTime: 30_000,
    retry: false,
  }).subscribe(() => {});
  const before = stop;
  stop = () => {
    before();
    leave();
  };
  return read;
}

test("a page without a position asks from beyond the end, reads its lists once more at the next question, and then only asks", async () => {
  const tasks = shown("tasks");
  await follow();
  expect(asked).toEqual([start]);
  expect(tasks).toHaveBeenCalledTimes(1);
  await pass(5);
  expect(tasks).toHaveBeenCalledTimes(2);
  await pass(10);
  expect(asked).toEqual([start, "7", "7", "7"]);
  expect(tasks).toHaveBeenCalledTimes(2);
});

test("a change makes the page read its tasks, teams, teams to join and notifications again, and nothing else", async () => {
  await followAndSettle();
  const reads = [
    shown("tasks"),
    shown("projects"),
    shown("joinable-teams"),
    shown("notifications"),
    shown("admin"),
    shown("tasks", undefined, ["tasks", "ENG-1", "connection-events"]),
  ];
  client.setQueryData(["tasks", "left"], "read");
  await pass(0);
  const counts = () => reads.map((read) => read.mock.calls.length);
  log.lastSeq = 9;
  await pass(5);
  expect(counts()).toEqual([2, 2, 2, 2, 1, 1]);
  expect(client.getQueryState(["tasks", "left"])?.isInvalidated).toBe(true);
  await pass(5);
  await pass(20);
  expect(counts()).toEqual([2, 2, 2, 2, 1, 1]);
  expect(asked.slice(0, 3)).toEqual(["7", "9", "9"]);
});

test("the position moves without waiting for a read, and the repetition replaces a read that hangs or failed", async () => {
  await followAndSettle();
  const hanging = shown("tasks");
  const failing = shown("projects");
  await pass(0);
  hanging.mockImplementationOnce(() => new Promise(() => {}));
  failing.mockRejectedValueOnce(new Error("No"));
  log.lastSeq = 9;
  await pass(5);
  hanging.mockResolvedValueOnce("new");
  failing.mockResolvedValueOnce([]);
  await pass(5);
  expect(asked).toEqual(["7", "9"]);
  expect(client.getQueryData(["tasks"])).toBe("new");
  expect(client.getQueryState(["projects"])?.status).toBe("success");
  await pass(20);
  expect(hanging).toHaveBeenCalledTimes(3);
  expect(failing).toHaveBeenCalledTimes(3);
});

test("a read that takes longer than the time between two changes still finishes", async () => {
  await followAndSettle();
  const tasks = shown("tasks");
  await pass(0);
  tasks.mockImplementation(
    () => new Promise((done) => setTimeout(() => done("new"), 8_000)),
  );
  for (const seq of [9, 10, 11]) {
    log.lastSeq = seq;
    await pass(5);
  }
  expect(client.getQueryData(["tasks"])).toBe("new");
});

test("a read that was under way at a change is repeated once", async () => {
  await followAndSettle();
  const tasks = shown("tasks");
  await pass(4);
  tasks.mockImplementationOnce(
    () => new Promise((done) => setTimeout(() => done("old"), 3_000)),
  );
  void client.refetchQueries({ queryKey: ["tasks"] });
  log.lastSeq = 9;
  await pass(1);
  tasks.mockResolvedValue("new");
  await pass(4);
  expect(client.getQueryData(["tasks"])).toBe("old");
  await pass(1);
  expect(client.getQueryData(["tasks"])).toBe("new");
  await pass(20);
  expect(tasks).toHaveBeenCalledTimes(3);
});

const teams = { ENG: crypto.randomUUID(), OPS: crypto.randomUUID() };
const taskOf = (index: number, title = "Old") => ({
  id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  identifier: `ENG-${index + 1}`,
  number: index + 1,
  projectId: teams.ENG,
  title,
  description: "",
  statusId: teams.OPS,
  priority: 1,
  assigneeId: null,
  delegateId: null,
  holderId: null,
  creatorId: teams.OPS,
  parentId: null,
  dueOn: null,
  labelIds: [],
  isBlocked: false,
  childCounts: {
    triage: 0,
    backlog: 0,
    unstarted: 0,
    started: 0,
    completed: 0,
    canceled: 0,
  },
  version: title === "Old" ? 1 : 2,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  completedAt: null,
  canceledAt: null,
  archivedAt: null,
});

function serving(size: number, secondsPerPage = 0) {
  const server = {
    sent: [] as string[],
    title: "Old",
    priority: 1,
    status: 200,
    change: {},
  };
  const changed = () => ({
    ...taskOf(1, server.title),
    priority: server.priority,
  });
  const askLog = globalThis.fetch;
  vi.stubGlobal("fetch", async (request: Request) => {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname.endsWith("/events")) {
      const page = await (await askLog(request)).json();
      return Response.json({ ...page, ...(page.changed && server.change) });
    }
    const one = pathname.split("/tasks/")[1];
    const from = Number(searchParams.get("cursor"));
    server.sent.push(one ? "one" : `${searchParams.get("project")} ${from}`);
    if (one)
      return Response.json(server.status === 200 ? changed() : {}, server);
    if (secondsPerPage)
      await new Promise<void>((done, stop) => {
        setTimeout(done, secondsPerPage * 1000);
        request.signal.addEventListener("abort", () => stop(new Error("Gone")));
      });
    const until = Math.min(from + 200, size);
    const data = Array.from({ length: until - from }, (_, index) =>
      from + index === 1 ? changed() : taskOf(from + index),
    );
    const nextCursor = until < size ? String(until) : null;
    return Response.json({ data, nextCursor });
  });
  return server;
}

async function showLists(sort: TaskSort = "priority") {
  client.setQueryData(
    projectsQuery.queryKey,
    Object.entries(teams).map(([key, id]) => ({ key, id })) as Project[],
  );
  for (const key of ["ENG", "OPS"] as ProjectKey[]) {
    const { queryKey, queryFn } = projectTasksQuery(key, sort);
    shown("tasks", queryFn as never, queryKey);
  }
  await pass(0);
}

const titleShown = (sort: TaskSort = "priority") =>
  client.getQueryData(
    projectTasksQuery("ENG" as ProjectKey, sort).queryKey,
  )?.[1]?.title;

test("a list of many pages that began after the change is read to its end", async () => {
  serving(1_000);
  await followAndSettle();
  await showLists();
  const server = serving(1_000, 3);
  server.title = "New";
  log.lastSeq = 9;
  await pass(40);
  expect(server.sent.filter((page) => page.startsWith("ENG"))).toEqual(
    [0, 200, 400, 600, 800].map((from) => `ENG ${from}`),
  );
  expect(titleShown()).toBe("New");
});

test("a list of many pages whose next page does not come is read again", async () => {
  serving(1_000);
  await followAndSettle();
  await showLists();
  serving(1_000, 30);
  log.lastSeq = 9;
  await pass(5);
  serving(1_000).title = "New";
  await pass(5);
  expect(titleShown()).toBe("New");
});

test("a change in one team reads no list of another team", async () => {
  const server = serving(400);
  await followAndSettle();
  await showLists();
  const readAfter = async (change: object) => {
    server.sent = [];
    server.change = change;
    log.lastSeq += 1;
    await pass(10);
    return server.sent;
  };
  expect(await readAfter({ teamIds: [teams.OPS] })).toEqual([
    "OPS 0",
    "OPS 200",
  ]);
  expect((await readAfter({})).toSorted()).toEqual([
    "ENG 0",
    "ENG 200",
    "OPS 0",
    "OPS 200",
  ]);
  client.setQueryData(projectsQuery.queryKey, []);
  expect(await readAfter({ teamIds: [teams.OPS] })).toHaveLength(4);
});

const oneTask = { teamIds: [teams.ENG], taskIds: [taskOf(1).id] };
const inPages = ["ENG 0", "ENG 200"];

for (const [name, size, sort, change, sent] of [
  ["alone in a list of two pages", 400, "priority", {}, ["one"]],
  ["with its page when there is one", 200, "priority", {}, ["ENG 0"]],
  ["with every page in the order of changes", 400, "-updatedAt", {}, inPages],
  [
    "with every page when it has moved in the meantime",
    400,
    "priority",
    { priority: 2 },
    ["one", ...inPages],
  ],
  [
    "with every page when it cannot be read alone",
    400,
    "priority",
    { status: 404 },
    ["one", ...inPages],
  ],
] as const) {
  test(`a changed task is read ${name}`, async () => {
    const server = serving(size);
    await followAndSettle();
    await showLists(sort);
    server.sent = [];
    Object.assign(server, { title: "New", change: oneTask, ...change });
    log.lastSeq = 9;
    await pass(5);
    expect(server.sent).toEqual(sent);
    expect(titleShown(sort)).toBe("New");
    await pass(20);
    expect(server.sent).toEqual(sent);
  });
}

test("after an answer from saved data the lists are read again", async () => {
  await followAndSettle();
  vi.stubGlobal("navigator", {
    onLine: true,
    serviceWorker: { controller: 1 },
  });
  const askLog = globalThis.fetch;
  let saved = true;
  vi.stubGlobal("fetch", async (request: Request) =>
    request.url.includes("/events")
      ? askLog(request)
      : new Response(saved ? "old" : "new", {
          headers: saved ? { "resolay-saved-answer": "network" } : {},
        }),
  );
  const inbox = async () => (await apiFetch("/api/v1/notifications")).text();
  const read = shown("notifications", vi.fn(inbox));
  await pass(0);
  log.lastSeq = 9;
  await pass(5);
  expect(client.getQueryData(["notifications"])).toBe("old");
  saved = false;
  await pass(5);
  expect(client.getQueryData(["notifications"])).toBe("new");
  await pass(20);
  expect(read).toHaveBeenCalledTimes(3);
});

test("a question without an answer ends after ten seconds, and a later one is answered", async () => {
  vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
    const deadline = new AbortController();
    setTimeout(
      () => deadline.abort(new DOMException("Too late", "TimeoutError")),
      milliseconds,
    );
    return deadline.signal;
  });
  await followAndSettle();
  answer = (signal) =>
    new Promise((_, fail) =>
      signal.addEventListener("abort", () => fail(signal.reason)),
    );
  await pass(14.9);
  expect(client.isFetching()).toBe(1);
  await pass(0.1);
  expect(client.isFetching()).toBe(0);
  answer = null;
  await pass(60);
  expect(asked).toEqual(["7", "7"]);
  expect(client.getQueryState(changesQuery.queryKey)?.status).toBe("success");
});

test("a hidden tab asks nothing and asks at once when it is visible again", async () => {
  focusManager.setFocused(false);
  await follow();
  await pass(120);
  expect(asked).toEqual([]);
  focusManager.setFocused(true);
  await pass(0);
  expect(asked).toEqual([start]);
});

test("an offline tab asks nothing and asks at once when it is online again", async () => {
  await followAndSettle();
  browser.onLine = false;
  onlineManager.setOnline(false);
  await pass(120);
  expect(asked).toEqual([]);
  browser.onLine = true;
  onlineManager.setOnline(true);
  await pass(0);
  expect(asked).toEqual(["7"]);
});

test("after an error the next question comes after a minute, and then every five seconds again", async () => {
  await followAndSettle();
  answer = unavailable;
  await pass(5);
  await pass(59);
  expect(asked).toHaveLength(1);
  await pass(1);
  expect(asked).toHaveLength(2);
  answer = null;
  await pass(60);
  await pass(5);
  expect(asked).toEqual(["7", "7", "7", "7"]);
});

for (const [name, comeBack] of [
  [
    "visible",
    () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    },
  ],
  [
    "online",
    () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    },
  ],
] as const) {
  test(`after an error a page that becomes ${name} asks at once`, async () => {
    await followAndSettle();
    answer = unavailable;
    await pass(5);
    answer = null;
    comeBack();
    await pass(0);
    expect(asked).toHaveLength(2);
  });
}

async function busyWith(work: (done: Promise<void>) => Promise<unknown>) {
  const { promise, resolve } = Promise.withResolvers<void>();
  const working = work(promise);
  await pass(0);
  return async () => {
    resolve();
    await working;
  };
}

const whileOpen = (selector: string) => async () => {
  overlay = selector;
  return () => {
    overlay = "";
  };
};

const whileOn = (pathname: string) => async () => {
  const before = page.pathname;
  page.pathname = pathname;
  return () => {
    page.pathname = before;
  };
};

for (const [name, begin] of [
  ["a menu is open", whileOpen('[role="menu"]')],
  ["a dialog is open", whileOpen('[role="dialog"]')],
  ["an alert dialog is open", whileOpen('[role="alertdialog"]')],
  ["the link field is open", whileOpen("[data-link-popover]")],
  ["the settings are open", whileOn("/settings/admin/members")],
  ["a team's settings are open", whileOn("/teams/ENG/Settings")],
  ["a task is being saved", () => busyWith((done) => inTurn("a", () => done))],
  [
    "another write runs",
    () =>
      busyWith((done) =>
        client
          .getMutationCache()
          .build(client, { mutationFn: () => done })
          .execute(undefined),
      ),
  ],
] as const) {
  test(`while ${name} the page asks nothing, and shows the change afterwards`, async () => {
    await followAndSettle();
    const tasks = shown("tasks");
    await pass(0);
    const end = await begin();
    log.lastSeq = 9;
    await pass(30);
    expect(asked).toEqual([]);
    await end();
    await pass(5);
    expect(asked).toEqual(["7"]);
    expect(tasks).toHaveBeenCalledTimes(2);
  });

  test(`when ${name} before the answer arrives, the page keeps its position`, async () => {
    await followAndSettle();
    const tasks = shown("tasks");
    const { promise, resolve } = Promise.withResolvers<Response>();
    answer = () => promise;
    await pass(5);
    const end = await begin();
    resolve(Response.json({ data: [], lastSeq: 9, changed: true }));
    answer = null;
    log.lastSeq = 9;
    await pass(5);
    expect(tasks).toHaveBeenCalledTimes(1);
    await end();
    await pass(5);
    expect(asked).toEqual(["7", "7"]);
    expect(tasks).toHaveBeenCalledTimes(2);
  });
}

const listOf = (view: MyTasksView) =>
  myTasksQuery(view, displayViews.myTasks.builtIn).queryKey;
const assigned = listOf("assigneeOrDelegate");

test("the open list of assigned tasks is read every thirty seconds without a change, and the other lists are not", async () => {
  await followAndSettle();
  const mine = shown("tasks", undefined, assigned);
  const others = [
    shown("tasks", undefined, listOf("created")),
    shown("tasks", undefined, ["tasks", "project", "ENG"]),
  ];
  const left = vi.fn(async () => "read");
  await client.fetchQuery({ queryKey: [...assigned, "left"], queryFn: left });
  await pass(29);
  expect(mine).toHaveBeenCalledTimes(1);
  await pass(1);
  expect(mine).toHaveBeenCalledTimes(2);
  mine.mockRejectedValueOnce(new Error("No"));
  await pass(30);
  expect(mine).toHaveBeenCalledTimes(3);
  await pass(29);
  expect(mine).toHaveBeenCalledTimes(3);
  await pass(1);
  expect(mine).toHaveBeenCalledTimes(4);
  for (const other of [...others, left]) expect(other).toHaveBeenCalledTimes(1);
});

test("a read of the assigned tasks that takes longer than five seconds still finishes", async () => {
  await followAndSettle();
  const mine = shown("tasks", undefined, assigned);
  await pass(0);
  mine.mockImplementationOnce(
    () => new Promise((done) => setTimeout(() => done("new"), 12_000)),
  );
  await pass(42);
  expect(client.getQueryData(assigned)).toBe("new");
  expect(mine).toHaveBeenCalledTimes(2);
});

for (const [name, begin] of [
  ["a menu is open", whileOpen('[role="menu"]')],
  ["a dialog is open", whileOpen('[role="dialog"]')],
  ["a task is being saved", () => busyWith((done) => inTurn("a", () => done))],
  [
    "the tab is hidden",
    async () => {
      focusManager.setFocused(false);
      return () => focusManager.setFocused(true);
    },
  ],
  [
    "the browser is offline",
    async () => {
      browser.onLine = false;
      return () => {
        browser.onLine = true;
      };
    },
  ],
] as const) {
  test(`while ${name} the assigned tasks are not read, and they are read afterwards`, async () => {
    await followAndSettle();
    const mine = shown("tasks", undefined, assigned);
    await pass(0);
    const end = await begin();
    await pass(60);
    expect(mine).toHaveBeenCalledTimes(1);
    await end();
    await pass(5);
    expect(mine).toHaveBeenCalledTimes(2);
  });
}

test("a page that opens in the settings reads once more after it left them", async () => {
  page.pathname = "/settings/profile";
  await follow();
  const teams = shown("projects");
  await pass(30);
  expect(asked).toEqual([]);
  page.pathname = "/teams/ENG";
  await pass(10);
  expect(asked).toEqual([start, "7"]);
  expect(teams).toHaveBeenCalledTimes(2);
});
