import {
  environmentManager,
  focusManager,
  onlineManager,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { changesQuery, followFromNow } from "./follow-changes.ts";
import { inTurn } from "./task-writes.ts";

const asInTheApp = {
  defaultOptions: { queries: { staleTime: 30_000, networkMode: "always" } },
} as const;
const browser = { onLine: true };
let overlay: object | null;
let log: { lastSeq: number; newestNotificationSeq: number };
let refuse: (() => Response) | null;
let asked: string[];
let client: QueryClient;
let stop: () => void;

beforeEach(() => {
  environmentManager.setIsServer(() => false);
  vi.useFakeTimers();
  browser.onLine = true;
  overlay = null;
  log = { lastSeq: 7, newestNotificationSeq: 0 };
  refuse = null;
  asked = [];
  vi.stubGlobal("navigator", browser);
  vi.stubGlobal("location", { href: "https://resolay.example.test/" });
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

function shown(subject: string, read = vi.fn(async () => "read")) {
  const leave = new QueryObserver(client, {
    queryKey: [subject],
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

test("a change makes the page read its tasks, teams and notifications again once, and nothing else", async () => {
  await follow();
  const followed = ["tasks", "projects", "notifications"].map((subject) =>
    shown(subject),
  );
  const settings = shown("admin");
  log.lastSeq = 9;
  await pass(20);
  for (const read of followed) expect(read).toHaveBeenCalledTimes(2);
  expect(settings).toHaveBeenCalledTimes(1);
  expect(asked.slice(1, 3)).toEqual(["7", "9"]);
});

test("a notification written after the answer that covered its event is read as well", async () => {
  await follow();
  const inbox = shown("notifications");
  log.lastSeq = 9;
  await pass(5);
  expect(inbox).toHaveBeenCalledTimes(2);
  log.newestNotificationSeq = 9;
  await pass(5);
  expect(inbox).toHaveBeenCalledTimes(3);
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

test("a change waits while a menu or dialog is open or a task is being saved, and shows afterwards", async () => {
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
  saved();
  await saving;
  await pass(5);
  expect(tasks).toHaveBeenCalledTimes(2);
  await pass(10);
  expect(tasks).toHaveBeenCalledTimes(2);
});

test("a list that is still loading when the change is reported is read again after it loaded", async () => {
  await follow();
  let loaded = (_: string) => {};
  const read = vi
    .fn(async () => "new")
    .mockImplementationOnce(() => new Promise((done) => (loaded = done)));
  shown("tasks", read);
  log.lastSeq = 9;
  await pass(5);
  expect(read).toHaveBeenCalledTimes(1);
  loaded("old");
  await pass(0);
  expect(client.getQueryData(["tasks"])).toBe("new");
});

test("a change stays reported until the page could read it", async () => {
  await follow();
  const read = shown("tasks");
  await pass(0);
  read.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  log.lastSeq = 9;
  await pass(5);
  expect(client.getQueryData(changesQuery.queryKey)?.lastSeq).toBe(7);
  await pass(10);
  expect(read).toHaveBeenCalledTimes(3);
  expect(client.getQueryData(changesQuery.queryKey)?.lastSeq).toBe(9);
});
