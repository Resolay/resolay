import { ProblemError } from "@resolay/sdk";
import {
  environmentManager,
  focusManager,
  onlineManager,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { apiFetch } from "./api.ts";
import { changesQuery, followFromNow } from "./follow-changes.ts";
import { savedAnswerHeader } from "./offline.ts";
import { inTurn } from "./task-writes.ts";

const asInTheApp = {
  defaultOptions: { queries: { staleTime: 30_000, networkMode: "always" } },
} as const;
const browser = { onLine: true };
let overlay: object | null;
let log: { lastSeq: number };
let page: { href: string; pathname: string };
let refuse: (() => Response | Promise<Response>) | null;
let asked: string[];
let client: QueryClient;
let stop: () => void;

beforeEach(() => {
  environmentManager.setIsServer(() => false);
  vi.useFakeTimers();
  browser.onLine = true;
  overlay = null;
  log = { lastSeq: 7 };
  page = {
    href: "https://resolay.example.test/",
    pathname: "/my-tasks/assigned",
  };
  refuse = null;
  asked = [];
  vi.stubGlobal("navigator", browser);
  vi.stubGlobal("location", page);
  vi.stubGlobal("document", { querySelector: () => overlay });
  vi.stubGlobal("fetch", async ({ url }: Request) => {
    const after = new URL(url).searchParams.get("after") ?? "";
    asked.push(after);
    if (refuse) return refuse();
    return Response.json({
      data: [],
      ...log,
      changed: Number(after) < log.lastSeq,
    });
  });
  focusManager.setFocused(true);
  onlineManager.setOnline(true);
  client = new QueryClient(asInTheApp);
  client.mount();
  stop = () => {};
});

afterEach(async () => {
  stop();
  client.clear();
  client.unmount();
  vi.useRealTimers();
  refuse = null;
  browser.onLine = true;
  overlay = null;
  page.pathname = "/";
  focusManager.setFocused(true);
  await new QueryClient(asInTheApp).fetchQuery(changesQuery);
  focusManager.setFocused(undefined);
  vi.unstubAllGlobals();
});

const unavailable = () => Response.json({}, { status: 503 });
const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);

async function follow() {
  await followFromNow(client);
  stop = new QueryObserver(client, changesQuery).subscribe(() => {});
}

function shown(
  subject: string,
  read = vi.fn(async () => "read"),
  queryKey = [subject],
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

test("a quiet page asks every five seconds from the last known end and reads nothing again", async () => {
  await follow();
  const tasks = shown("tasks");
  await pass(15);
  expect(asked).toEqual([String(Number.MAX_SAFE_INTEGER), "7", "7", "7"]);
  expect(tasks).toHaveBeenCalledTimes(1);
});

test("a change makes the page read its tasks and teams again once and its notifications once more at the next question, and nothing else", async () => {
  await follow();
  const tasks = shown("tasks");
  const teams = shown("projects");
  const inbox = shown("notifications");
  const settings = shown("admin");
  const appEvents = shown(
    "tasks",
    vi.fn(async () => "read"),
    ["tasks", "ENG-1", "connection-events"],
  );
  await pass(0);
  log.lastSeq = 9;
  await pass(5);
  const reads = () =>
    [tasks, teams, inbox, settings, appEvents].map(
      (read) => read.mock.calls.length,
    );
  expect(reads()).toEqual([2, 2, 2, 1, 1]);
  await pass(5);
  expect(reads()).toEqual([2, 2, 3, 1, 1]);
  await pass(20);
  expect(reads()).toEqual([2, 2, 3, 1, 1]);
  expect(asked.slice(1, 3)).toEqual(["7", "9"]);
});

test("the app starts after one second without an answer, and the late answer counts as a change", async () => {
  let answer = (_: Response) => {};
  refuse = () => new Promise((resolve) => (answer = resolve));
  let started = 0;
  const start = () => followFromNow(client).then(() => (started += 1));
  void start();
  await pass(0.9);
  expect(started).toBe(0);
  await pass(0.1);
  expect(started).toBe(1);
  void start();
  await pass(0);
  expect(started).toBe(2);
  stop = new QueryObserver(client, changesQuery).subscribe(() => {});
  const tasks = shown("tasks");
  await pass(0);
  expect(tasks).toHaveBeenCalledTimes(1);
  answer(Response.json({ data: [], lastSeq: 7, changed: false }));
  refuse = null;
  await pass(0);
  expect(tasks).toHaveBeenCalledTimes(2);
  expect(asked).toHaveLength(1);
});

test("a hidden tab asks nothing and asks at once when it is visible again", async () => {
  await follow();
  focusManager.setFocused(false);
  await pass(120);
  expect(asked).toHaveLength(1);
  focusManager.setFocused(true);
  await pass(0);
  expect(asked).toHaveLength(2);
});

test("a tab that opens hidden asks nothing until it is visible", async () => {
  focusManager.setFocused(false);
  await follow();
  await pass(30);
  expect(asked).toEqual([]);
  focusManager.setFocused(true);
  await pass(0);
  expect(asked).toHaveLength(1);
});

test("an offline tab asks nothing and asks again when it is online", async () => {
  await follow();
  browser.onLine = false;
  onlineManager.setOnline(false);
  await pass(120);
  expect(asked).toHaveLength(1);
  browser.onLine = true;
  onlineManager.setOnline(true);
  await pass(0);
  expect(asked).toHaveLength(2);
});

test("after errors the page waits longer, at most a minute, and returns to five seconds", async () => {
  await follow();
  refuse = unavailable;
  const waits: number[] = [];
  let waited = 0;
  while (waits.length < 6) {
    const before = asked.length;
    await pass(5);
    waited += 5;
    if (asked.length > before) {
      waits.push(waited);
      waited = 0;
    }
  }
  expect(waits).toEqual([5, 10, 20, 40, 60, 60]);
  refuse = null;
  await pass(60);
  const recovered = asked.length;
  await pass(5);
  expect(asked).toHaveLength(recovered + 1);
});

test("a visible tab asks at once although it waits after an error", async () => {
  await follow();
  refuse = unavailable;
  await pass(15);
  const failed = asked.length;
  refuse = null;
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await pass(0);
  expect(asked).toHaveLength(failed + 1);
});

test("a change waits while a menu or dialog is open or something is being saved, and shows afterwards", async () => {
  await follow();
  const tasks = shown("tasks");
  await pass(0);
  overlay = {};
  log.lastSeq = 9;
  await pass(10);
  expect(tasks).toHaveBeenCalledTimes(1);
  let saved = () => {};
  const saving = inTurn(
    "task",
    () => new Promise<void>((done) => (saved = done)),
  );
  overlay = null;
  await pass(10);
  expect(tasks).toHaveBeenCalledTimes(1);
  let sent = () => {};
  const sending = client
    .getMutationCache()
    .build(client, {
      mutationFn: () => new Promise<void>((done) => (sent = done)),
    })
    .execute(undefined);
  await pass(0);
  saved();
  await saving;
  await pass(10);
  expect(tasks).toHaveBeenCalledTimes(1);
  sent();
  await sending;
  await pass(5);
  expect(tasks).toHaveBeenCalledTimes(2);
  await pass(10);
  expect(tasks).toHaveBeenCalledTimes(2);
});

test("the first change after a failed start waits for an open menu as well", async () => {
  refuse = unavailable;
  await follow();
  refuse = null;
  const tasks = shown("tasks");
  overlay = {};
  await pass(30);
  expect(tasks).toHaveBeenCalledTimes(1);
  overlay = null;
  await pass(5);
  expect(tasks).toHaveBeenCalledTimes(2);
});

for (const path of ["/settings/admin/members", "/teams/ENG/settings"]) {
  test(`${path} follows nothing, and the page after it shows the change`, async () => {
    await follow();
    const teams = shown("projects");
    await pass(0);
    page.pathname = path;
    log.lastSeq = 9;
    await pass(30);
    expect(asked).toHaveLength(1);
    expect(teams).toHaveBeenCalledTimes(1);
    page.pathname = "/teams/ENG/active";
    await pass(5);
    expect(teams).toHaveBeenCalledTimes(2);
  });
}

function heldRead() {
  let loaded = (_: string) => {};
  const read = vi
    .fn(async () => "new")
    .mockImplementationOnce(() => new Promise((done) => (loaded = done)));
  return { read, load: () => loaded("old") };
}

test("a list that is still loading when the change is reported is read again after it loaded", async () => {
  await follow();
  const { read, load } = heldRead();
  shown("tasks", read);
  log.lastSeq = 9;
  await pass(5);
  expect(read).toHaveBeenCalledTimes(1);
  load();
  await pass(0);
  expect(client.getQueryData(["tasks"])).toBe("new");
});

test("a menu that opens while the page waits for a loading list keeps the change back", async () => {
  await follow();
  const { read, load } = heldRead();
  shown("tasks", read);
  log.lastSeq = 9;
  await pass(5);
  overlay = {};
  load();
  await pass(10);
  expect(read).toHaveBeenCalledTimes(1);
  overlay = null;
  await pass(5);
  expect(read).toHaveBeenCalledTimes(2);
});

const known = () => client.getQueryData(changesQuery.queryKey)?.lastSeq;
const answering = (status: number) =>
  new ProblemError({ type: "about:blank", title: "No", status, code: "no" });

for (const [name, error, moves] of [
  ["403", answering(403), true],
  ["404", answering(404), true],
  ["429", answering(429), false],
  ["500", answering(500), false],
  ["a failed connection", new TypeError("Failed to fetch"), false],
] as const) {
  test(`${name} ${moves ? "counts as an answer" : "keeps the change for the next question, also behind the 404 of another read"}`, async () => {
    await follow();
    const gone = shown("tasks");
    const teams = shown("projects");
    await pass(0);
    gone.mockRejectedValueOnce(answering(404));
    teams.mockImplementationOnce(async () => {
      await Promise.resolve();
      throw error;
    });
    log.lastSeq = 9;
    await pass(5);
    expect(known()).toBe(moves ? 9 : 7);
    await pass(10);
    expect(known()).toBe(9);
    expect(teams).toHaveBeenCalledTimes(moves ? 2 : 3);
  });
}

test("a read that the service worker answers from saved data keeps the change for the next question", async () => {
  await follow();
  const read = shown(
    "tasks",
    vi.fn(async () => (await apiFetch("/api/v1/tasks")).text()),
  );
  await pass(0);
  const send = fetch;
  vi.stubGlobal("fetch", async (request: Request) =>
    request.url.endsWith("/tasks")
      ? new Response("old", { headers: { [savedAnswerHeader]: "network" } })
      : send(request),
  );
  log.lastSeq = 9;
  await pass(5);
  expect(read).toHaveBeenCalledTimes(2);
  expect(known()).toBe(7);
  vi.stubGlobal("fetch", send);
  await pass(10);
  expect(known()).toBe(9);
});
