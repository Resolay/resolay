import {
  environmentManager,
  focusManager,
  onlineManager,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { apiFetch, myTasksQuery } from "./api.ts";
import { displayViews } from "./display-options.ts";
import { changesQuery } from "./follow-changes.ts";
import type { MyTasksView } from "./my-tasks.ts";
import { inTurn } from "./task-writes.ts";

const record = vi.hoisted(() => {
  const watching: ((finished: { getEntries: () => object[] }) => void)[] = [];
  vi.stubGlobal(
    "PerformanceObserver",
    class {
      constructor(watch: (typeof watching)[number]) {
        watching.push(watch);
      }
      observe() {}
    },
  );
  return (name: string) => {
    for (const watch of watching) watch({ getEntries: () => [{ name }] });
  };
});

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
    record(url);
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
  read = vi.fn(async () => "read"),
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

test("a change makes the page read its tasks, teams, teams to join and notifications again, the notifications once more at the next question, and nothing else", async () => {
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
  expect(counts()).toEqual([2, 2, 2, 3, 1, 1]);
  await pass(20);
  expect(counts()).toEqual([2, 2, 2, 3, 1, 1]);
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
  failing.mockResolvedValueOnce("new");
  await pass(5);
  expect(asked).toEqual(["7", "9"]);
  expect(client.getQueryData(["tasks"])).toBe("new");
  expect(client.getQueryData(["projects"])).toBe("new");
  await pass(20);
  expect(hanging).toHaveBeenCalledTimes(3);
  expect(failing).toHaveBeenCalledTimes(3);
});

const inPages =
  (pages: number, secondsPerPage: number, value = "new") =>
  async () => {
    for (let page = 0; page < pages; page += 1) {
      await new Promise((done) => setTimeout(done, secondsPerPage * 1000));
      record("https://resolay.example.test/api/v1/tasks");
    }
    return value;
  };

test("a read that was under way at a change is repeated once", async () => {
  await followAndSettle();
  const ending = shown("tasks");
  const running = shown("projects");
  await pass(4);
  ending.mockImplementationOnce(inPages(1, 3, "old"));
  running.mockImplementationOnce(inPages(10, 2, "old"));
  for (const subject of ["tasks", "projects"])
    void client.refetchQueries({ queryKey: [subject] });
  log.lastSeq = 9;
  await pass(5);
  expect(client.getQueryData(["tasks"])).toBe("old");
  ending.mockResolvedValue("new");
  running.mockResolvedValue("new");
  await pass(1);
  expect(client.getQueryData(["tasks"])).toBe("new");
  expect(client.getQueryData(["projects"])).toBe("new");
  await pass(20);
  expect(ending).toHaveBeenCalledTimes(3);
  expect(running).toHaveBeenCalledTimes(3);
});

test("a first read that was under way at a change finishes and is repeated once", async () => {
  await followAndSettle();
  const tasks = shown("tasks", vi.fn(inPages(4, 3, "old")));
  log.lastSeq = 9;
  await pass(12);
  expect(client.getQueryData(["tasks"])).toBe("old");
  tasks.mockResolvedValue("new");
  await pass(3);
  expect(client.getQueryData(["tasks"])).toBe("new");
  await pass(20);
  expect(tasks).toHaveBeenCalledTimes(2);
});

test("a long read that began after the change is read to its end, and only once", async () => {
  await followAndSettle();
  const tasks = shown("tasks");
  const inbox = shown("notifications");
  await pass(0);
  tasks.mockImplementation(inPages(5, 3));
  inbox.mockImplementation(inPages(5, 3));
  log.lastSeq = 9;
  await pass(20);
  expect(client.getQueryData(["tasks"])).toBe("new");
  await pass(40);
  expect(tasks).toHaveBeenCalledTimes(2);
  expect(inbox).toHaveBeenCalledTimes(3);
});

test("a read that began after the one under way at the change had ended is not stopped", async () => {
  await followAndSettle();
  const tasks = shown("tasks");
  await pass(4);
  tasks.mockImplementationOnce(inPages(1, 2, "old"));
  void client.refetchQueries({ queryKey: ["tasks"] });
  log.lastSeq = 9;
  await pass(4);
  tasks.mockImplementationOnce(inPages(5, 1));
  void client.refetchQueries({ queryKey: ["tasks"] });
  await pass(5);
  expect(client.getQueryData(["tasks"])).toBe("new");
  expect(tasks).toHaveBeenCalledTimes(3);
});

test("a long read that stops making progress is read again", async () => {
  await followAndSettle();
  const tasks = shown("tasks");
  await pass(0);
  tasks.mockImplementationOnce(async () => {
    await inPages(2, 3)();
    return new Promise(() => {});
  });
  log.lastSeq = 9;
  await pass(15);
  expect(tasks).toHaveBeenCalledTimes(2);
  tasks.mockResolvedValue("new");
  await pass(5);
  expect(client.getQueryData(["tasks"])).toBe("new");
  await pass(20);
  expect(tasks).toHaveBeenCalledTimes(3);
});

test("a read that was canceled after a change is repeated", async () => {
  await followAndSettle();
  const tasks = shown("tasks");
  await pass(0);
  tasks.mockImplementationOnce(() => new Promise(() => {}));
  log.lastSeq = 9;
  await pass(5);
  await client.cancelQueries({ queryKey: ["tasks"] });
  tasks.mockResolvedValue("new");
  await pass(5);
  expect(client.getQueryData(["tasks"])).toBe("new");
  await pass(20);
  expect(tasks).toHaveBeenCalledTimes(3);
});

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
  const read = async () => (await apiFetch("/api/v1/projects")).text();
  const teams = shown("projects", vi.fn(read));
  await pass(0);
  log.lastSeq = 9;
  await pass(5);
  expect(client.getQueryData(["projects"])).toBe("old");
  saved = false;
  await pass(5);
  expect(client.getQueryData(["projects"])).toBe("new");
  await pass(20);
  expect(teams).toHaveBeenCalledTimes(3);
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
