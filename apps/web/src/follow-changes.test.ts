import { type ListedTask, listTasksRoute, type User } from "@resolay/schema";
import {
  environmentManager,
  focusManager,
  onlineManager,
  QueryClient,
  type QueryFunctionContext,
  QueryObserver,
} from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  api,
  apiFetch,
  captureSession,
  meQuery,
  myTasksQuery,
  showSavedTask,
} from "./api.ts";
import { connectivity } from "./connectivity.ts";
import { displayViews } from "./display-options.ts";
import {
  changesQuery,
  readAfterReconnect,
  readAgainUnderControl,
  rememberRead,
} from "./follow-changes.ts";
import type { MyTasksView } from "./my-tasks.ts";
import { savedAnswerHeader } from "./offline.ts";
import { inTurn, keepingNewerShownTasks } from "./task-writes.ts";

const asInTheApp = {
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      networkMode: "always",
      persister: rememberRead,
    },
  },
} as const;
const browser = { onLine: true };
let overlay: string;
let log: { lastSeq: number };
let page: { href: string; pathname: string };
let answer: ((signal: AbortSignal) => Response | Promise<Response>) | null;
let asked: string[];
let readTask: () => Response | Promise<Response>;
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
    pathname: "/my-tasks/assigned",
  };
  answer = null;
  asked = [];
  readTask = () => new Response("old");
  vi.stubGlobal("navigator", browser);
  vi.stubGlobal("location", page);
  vi.stubGlobal("document", {
    querySelector: (selector: string) =>
      overlay !== "" && selector.includes(overlay) ? {} : null,
  });
  vi.stubGlobal("fetch", async ({ url, signal }: Request) => {
    const request = new URL(url);
    if (request.pathname !== "/api/v1/events") return readTask();
    const after = request.searchParams.get("after") ?? "";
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
  const unsubscribe = readAfterReconnect(client);
  const leave = new QueryObserver(client, changesQuery).subscribe(() => {});
  stop = () => {
    unsubscribe();
    leave();
  };
  await pass(0);
}

async function followAndSettle() {
  await follow();
  await pass(5);
  asked = [];
}

const defaultRead = () =>
  vi.fn(async (_context: QueryFunctionContext) => "read");

function observe(
  subject: string,
  read: (context: QueryFunctionContext) => Promise<unknown>,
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
}

function shown(
  subject: string,
  read = defaultRead(),
  queryKey: readonly unknown[] = [subject],
) {
  observe(subject, read, queryKey);
  return read;
}

test("a page without a position refreshes on the first look and then only asks", async () => {
  const tasks = shown("tasks");
  await follow();
  expect(asked).toEqual([start]);
  expect(tasks).toHaveBeenCalledTimes(2);
  await pass(5);
  expect(tasks).toHaveBeenCalledTimes(2);
  await pass(10);
  expect(asked).toEqual([start, "7", "7", "7"]);
  expect(tasks).toHaveBeenCalledTimes(2);
});

test("a change refreshes all followed queries once", async () => {
  await followAndSettle();
  const reads = [
    shown("tasks"),
    shown("projects"),
    shown("favorites"),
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
  expect(counts()).toEqual([2, 2, 2, 2, 2, 1, 1]);
  expect(client.getQueryState(["tasks", "left"])?.isInvalidated).toBe(true);
  await pass(20);
  expect(counts()).toEqual([2, 2, 2, 2, 2, 1, 1]);
  expect(asked.slice(0, 3)).toEqual(["7", "9", "9"]);
});

function slowList() {
  const pages: { signal: AbortSignal; reply: (text: string) => void }[] = [];
  const starts = vi.fn(async ({ signal }: QueryFunctionContext) => {
    const rows: string[] = [];
    for (let index = 0; index < 10; index++) {
      const { promise, resolve } = Promise.withResolvers<string>();
      pages.push({ signal, reply: resolve });
      rows.push(await promise);
    }
    return rows;
  });
  observe("tasks", starts);
  const reply = async (offset: number, count: number, word: string) => {
    for (let index = offset; index < offset + count; index++) {
      expect(pages[index]?.signal.aborted).toBe(false);
      pages[index]?.reply(word);
      await pass(0);
    }
  };
  return { starts, pages, reply };
}

test("a change during a ten-page read waits for the whole read and then refreshes once", async () => {
  await followAndSettle();
  const { starts, pages, reply } = slowList();
  await reply(0, 3, "old");
  log.lastSeq = 9;
  await pass(5);
  expect(starts).toHaveBeenCalledTimes(1);
  await reply(3, 7, "old");
  expect(client.getQueryData(["tasks"])).toEqual(Array(10).fill("old"));
  await pass(5);
  await reply(10, 10, "new");
  expect(client.getQueryData(["tasks"])).toEqual(Array(10).fill("new"));
  await pass(5);
  expect(pages).toHaveLength(20);
});

test("a change at every look for a minute uses at most 70 page requests including catch-up", async () => {
  await followAndSettle();
  client.setQueryData(["tasks"], []);
  const { starts, pages, reply } = slowList();
  for (let look = 0; look < 12; look++) {
    log.lastSeq++;
    await pass(5);
    await reply(look * 5, 5, String(log.lastSeq));
    if (look % 2 === 1) {
      expect(client.getQueryData(["tasks"])).toHaveLength(10);
      expect(starts).toHaveBeenCalledTimes((look + 1) / 2);
    }
  }
  await pass(5);
  await reply(60, 10, "latest");
  await pass(10);
  expect(client.getQueryData(["tasks"])).toEqual(Array(10).fill("latest"));
  expect(pages).toHaveLength(70);
});

test("the cursor moves while a read hangs and a failed read is tried again", async () => {
  await followAndSettle();
  const hanging = shown("tasks");
  const failing = shown("projects");
  await pass(0);
  const held = Promise.withResolvers<string>();
  hanging.mockImplementationOnce(() => held.promise);
  failing.mockRejectedValueOnce(new Error("Unavailable"));
  log.lastSeq = 9;
  await pass(5);
  failing.mockResolvedValueOnce("new");
  await pass(5);
  expect(asked).toEqual(["7", "9"]);
  expect(hanging).toHaveBeenCalledTimes(2);
  expect(client.getQueryData(["projects"])).toBe("new");
  held.resolve("new");
  await pass(10);
  expect(hanging).toHaveBeenCalledTimes(2);
  expect(client.getQueryData(["tasks"])).toBe("new");
});

for (const [failure, fail] of [
  [
    "a dropped read",
    () => {
      throw new TypeError("Failed to fetch");
    },
  ],
  ["reads that fail until the server returns", () => unavailable()],
  [
    "a stored answer",
    () => new Response("old", { headers: { [savedAnswerHeader]: "server" } }),
  ],
] as const) {
  test(`${failure} leaves the list due on the next look`, async () => {
    await followAndSettle();
    const request = shown(
      "tasks",
      vi.fn(({ signal }: QueryFunctionContext) => awaitedText(signal)),
    );
    await pass(0);
    const errors = vi.fn(fail);
    readTask = errors;
    log.lastSeq = 9;
    const failed =
      failure === "reads that fail until the server returns" ? 3 : 1;
    await pass(5 * failed);
    expect(errors).toHaveBeenCalledTimes(failed);
    expect(client.getQueryData(["tasks"])).toBe("old");
    readTask = () => new Response("new");
    await pass(5);
    expect(client.getQueryData(["tasks"])).toBe("new");
    await pass(10);
    expect(request).toHaveBeenCalledTimes(failed + 2);
  });
}

const awaitedText = async (signal: AbortSignal) => {
  const response = await apiFetch("/api/v1/tasks/ENG-1", { signal });
  if (!response.ok) throw new Error("Read failed");
  return response.text();
};

const listAnswer = () => Response.json({ data: [], nextCursor: null });
const listRead = () =>
  shown(
    "tasks",
    vi.fn(async ({ signal }: QueryFunctionContext) => {
      await api.request(listTasksRoute, { signal });
      return "read";
    }),
  );

test("a refused list read waits for the next change before trying again", async () => {
  await followAndSettle();
  readTask = listAnswer;
  const read = listRead();
  await pass(0);
  readTask = () => Response.json({}, { status: 404 });
  log.lastSeq++;
  await pass(20);
  expect(read).toHaveBeenCalledTimes(2);
  expect(client.getQueryState(["tasks"])?.error).toMatchObject({ status: 404 });
  readTask = listAnswer;
  log.lastSeq++;
  await pass(5);
  expect(read).toHaveBeenCalledTimes(3);
  expect(client.getQueryState(["tasks"])?.status).toBe("success");
});

test("a list read with a 503 keeps trying at later looks until it succeeds", async () => {
  await followAndSettle();
  readTask = listAnswer;
  const read = listRead();
  await pass(0);
  readTask = unavailable;
  log.lastSeq++;
  await pass(15);
  expect(read).toHaveBeenCalledTimes(4);
  expect(client.getQueryState(["tasks"])?.error).toMatchObject({ status: 503 });
  readTask = listAnswer;
  await pass(15);
  expect(read).toHaveBeenCalledTimes(5);
  expect(client.getQueryState(["tasks"])?.status).toBe("success");
});

test("an older list response leaves the page's saved task in place", async () => {
  await followAndSettle();
  const person = { id: "person" } as User;
  client.setQueryData(meQuery.queryKey, person);
  const old = { id: "task", title: "old", version: 1 } as ListedTask;
  const saved = { ...old, title: "saved", version: 2 };
  client.setQueryData(["tasks"], [old]);
  const answer = Promise.withResolvers<ListedTask[]>();
  const read = vi.fn(keepingNewerShownTasks(() => answer.promise));
  observe("tasks", read);
  log.lastSeq = 9;
  await pass(5);
  await inTurn(old.id, async () =>
    showSavedTask(client, saved, captureSession(client)),
  );
  answer.resolve([old]);
  await pass(10);
  expect(client.getQueryData(["tasks"])).toEqual([saved]);
  expect(read).toHaveBeenCalledTimes(1);
});

test("a menu holds a follow-up that was already due", async () => {
  await followAndSettle();
  const { starts, reply } = slowList();
  log.lastSeq = 9;
  await pass(5);
  overlay = '[role="menu"]';
  await reply(0, 10, "old");
  await pass(15);
  expect(starts).toHaveBeenCalledTimes(1);
  overlay = "";
  await pass(5);
  await reply(10, 10, "new");
  expect(starts).toHaveBeenCalledTimes(2);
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
  await pass(5);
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
  answer = () => new Response("Forbidden", { status: 403 });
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

test.each([
  [502, undefined, 5],
  [503, "2", 5],
  [504, undefined, 5],
  [503, "12", 12],
  [503, "90", 60],
  [503, "invalid", 5],
  [503, new Date("2026-01-01T00:00:17Z").toUTCString(), 7],
] as const)(
  "a proxy response %i with Retry-After %s is retried in %i seconds",
  async (status, retryAfter, seconds) => {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    await followAndSettle();
    answer = () =>
      new Response("<html>Unavailable</html>", {
        status,
        headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
      });
    await pass(5);
    answer = null;
    await pass(seconds - 0.001);
    if (seconds > 5) {
      connectivity.observe({
        kind: "network-failure",
        request: connectivity.requestSent(),
      });
      connectivity.observe({ kind: "browser-online" });
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      await pass(0);
    }
    expect(asked).toEqual(["7"]);
    await pass(0.001);
    expect(asked).toEqual(["7", "7"]);
    expect(client.getQueryState(changesQuery.queryKey)?.status).toBe("success");
  },
);

test("an unreadable proxy response keeps the one-minute interval", async () => {
  await followAndSettle();
  answer = () => new Response("<html>Maintenance</html>");
  await pass(5);
  answer = null;
  await pass(59);
  expect(asked).toHaveLength(1);
  await pass(1);
  expect(asked).toHaveLength(2);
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

test.each(["labels", "the next poll"])(
  "a live answer from %s after a saved team list refreshes the shown lists without a change event",
  async (first) => {
    await followAndSettle();
    vi.stubGlobal("navigator", {
      ...browser,
      serviceWorker: { controller: {} },
    });
    vi.stubGlobal("location", new URL(page.href));
    const key = ["tasks", "project", "ENG", "priority", undefined];
    const path =
      "/api/v1/tasks?project=ENG&sort=priority&limit=200&rowContext=true";
    const mine = shown("tasks", undefined, assigned);
    const inbox = shown("notifications");
    const fetch = globalThis.fetch;
    let saved = true;
    vi.stubGlobal("fetch", (request: Request) =>
      request.url.endsWith(path)
        ? Response.json(
            { data: [{ title: saved ? "Saved" : "Current" }] },
            { headers: saved ? { [savedAnswerHeader]: "network" } : {} },
          )
        : fetch(request),
    );
    const read = vi.fn(async () => (await (await apiFetch(path)).json()).data);
    shown("tasks", read, key);
    await pass(0);
    expect(client.getQueryData(key)).toEqual([{ title: "Saved" }]);
    saved = false;
    if (first === "labels")
      await apiFetch("/api/v1/labels?project=ENG&limit=200");
    await pass(5);
    expect(client.getQueryData(key)).toEqual([{ title: "Current" }]);
    await pass(5);
    for (const list of [mine, inbox, read])
      expect(list).toHaveBeenCalledTimes(2);
  },
);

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

test("a page that comes under control reads the person first, then all it holds, also what was under way and what is no longer shown", async () => {
  await followAndSettle();
  const reads: string[] = [];
  const reading = (name: string) =>
    defaultRead().mockImplementation(async () => {
      reads.push(name);
      return name;
    });
  shown("tasks", reading("tasks"));
  shown("me", reading("me"), meQuery.queryKey);
  await client.fetchQuery({ queryKey: ["left"], queryFn: reading("left") });
  const underWay = Promise.withResolvers<string>();
  const instance = defaultRead().mockReturnValueOnce(underWay.promise);
  shown("instance", instance);
  await pass(0);
  const again = readAgainUnderControl(client);
  await pass(0);
  expect(reads).toEqual(["tasks", "me", "left"]);

  underWay.resolve("read");
  await again;
  expect(reads[3]).toBe("me");
  expect(reads.slice(4)).toEqual(expect.arrayContaining(["tasks", "left"]));
  expect(instance).toHaveBeenCalledTimes(2);
});

test("a page that comes under control reads again what started before the person was read again", async () => {
  await followAndSettle();
  const me = shown("me", undefined, meQuery.queryKey);
  await pass(0);
  const person = Promise.withResolvers<string>();
  const underWay = Promise.withResolvers<string>();
  me.mockReturnValueOnce(person.promise);
  const again = readAgainUnderControl(client);
  await pass(0);
  const instance = defaultRead().mockReturnValueOnce(underWay.promise);
  shown("instance", instance);
  await pass(0);

  person.resolve("read");
  await pass(0);
  underWay.resolve("read");
  await again;
  expect(instance).toHaveBeenCalledTimes(2);
});

test.each(["me", "instance"] as const)(
  "a page that comes under control shows no change while and after reading %s again fails",
  async (failing) => {
    await followAndSettle();
    const instance = shown("instance");
    const reads = { me: shown("me", undefined, meQuery.queryKey), instance };
    await pass(0);
    const before = client.getQueryState([failing]);
    reads[failing].mockRejectedValue(new Error("No"));
    const again = readAgainUnderControl(client).catch(() => {});
    await pass(0);
    expect(client.getQueryState([failing])).toEqual(before);
    await again;

    expect(client.getQueryState([failing])).toEqual(before);
    expect(instance).toHaveBeenCalledTimes(failing === "me" ? 1 : 2);
  },
);
