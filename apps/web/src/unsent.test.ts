import {
  problemCatalog,
  problemMediaType,
  problemType,
  TaskDetail,
} from "@resolay/schema";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const id = (last: number) =>
  `01960000-0000-7000-8000-${String(last).padStart(12, "0")}`;
const [ada, grace] = [id(1), id(2)] as const;
const at = "2026-12-27T10:00:00.000Z";
const first = TaskDetail.parse({
  id: id(10),
  identifier: "ENG-1",
  projectId: id(11),
  number: 1,
  title: "Mend the fence",
  description: "",
  statusId: id(12),
  priority: 0,
  assigneeId: ada,
  delegateId: null,
  holderId: ada,
  holderSince: at,
  parentId: null,
  labelIds: [],
  dueOn: null,
  outcomeId: null,
  creatorId: ada,
  isBlocked: false,
  childCounts: {
    triage: 0,
    backlog: 0,
    unstarted: 0,
    started: 0,
    completed: 0,
    canceled: 0,
  },
  version: 7,
  createdAt: at,
  updatedAt: at,
  completedAt: null,
  canceledAt: null,
  archivedAt: null,
});

type Sent = { method: string; body: Record<string, unknown>; headers: Headers };
let server: {
  task: TaskDetail;
  signedIn: string;
  saved: string[];
  keys: Map<string, string>;
  writes: Sent[];
  network: "up" | "down" | "loses answers" | "never answers";
  refuse?: keyof typeof problemCatalog | undefined;
  status?: number | undefined;
};
let storage: Map<string, string>;

const refusal = (slug: keyof typeof problemCatalog) => {
  const { status, title } = problemCatalog[slug];
  return Response.json(
    { type: problemType(slug), title, status },
    { status, headers: { "content-type": problemMediaType } },
  );
};

function write({ body, headers, method }: Sent) {
  if (headers.get("resolay-expected-user") !== server.signedIn)
    return refusal("session-user-changed");
  if (server.refuse) return refusal(server.refuse);
  const key = headers.get("idempotency-key");
  const again = key && server.keys.get(key);
  if (again) return new Response(again);
  let answer: object;
  if (method === "POST") {
    server.saved.push(`${body.parentId ? "reply" : "comment"}: ${body.body}`);
    answer = {
      id: id(100 + server.saved.length),
      taskId: first.id,
      parentId: body.parentId,
      authorId: ada,
      kind: "discussion",
      body: body.body,
      createdAt: at,
      editedAt: null,
      deletedAt: null,
      resolvedAt: null,
      resolvedById: null,
    };
  } else {
    if (headers.get("if-match") !== `"${server.task.version}"`)
      return refusal("precondition-failed");
    const { handoffNote, ...fields } = body;
    const [[name, value] = []] = Object.entries({ ...fields, handoffNote });
    server.saved.push(`${name}: ${handoffNote ?? value}`);
    const version = server.task.version + 1;
    server.task = TaskDetail.parse({ ...server.task, ...fields, version });
    answer = { task: server.task, change: null };
  }
  if (key) server.keys.set(key, JSON.stringify(answer));
  return Response.json(answer);
}

async function answerTo(request: Request) {
  if (server.network === "down") throw new TypeError("Failed to fetch");
  if (request.url.endsWith("/me"))
    return server.refuse
      ? refusal(server.refuse)
      : Response.json({ id: server.signedIn });
  if (request.method === "GET") return Response.json(server.task);
  const { headers, method } = request;
  const sent = { method, body: await request.json(), headers };
  server.writes.push(sent);
  if (server.status) return new Response("", { status: server.status });
  const answer = write(sent);
  if (server.network === "loses answers") {
    server.network = "down";
    throw new TypeError("Failed to fetch");
  }
  if (server.network === "never answers") return new Promise<never>(() => {});
  return answer;
}

let closeTab = () => {};
async function openTab(person: string = ada) {
  closeTab();
  vi.resetModules();
  const { confirmThePerson } = await import("./session-tabs.ts");
  confirmThePerson(person);
  const { connectivity } = await import("./connectivity.ts");
  const unsent = await import("./unsent.ts");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, networkMode: "always" } },
  });
  client.setQueryData(["me"], { id: person });
  closeTab = unsent.followUnsent(client);
  const text = (fields: Partial<Parameters<typeof unsent.sendText>[1]>) => {
    const { id: taskId, identifier } = first;
    const base = { taskId, identifier, slot: first.id, text: "" };
    void unsent
      .sendText(client, { kind: "comment", ...base, ...fields })
      .catch(() => {});
  };
  return {
    comment: (words: string, id?: string) =>
      text({ text: words, parentId: null, ...(id && { id }) }),
    title: (words: string, over = [first.title]) =>
      text({ kind: "title", slot: `${first.id}/title`, text: words, over }),
    note: (words: string) =>
      text({
        kind: "note",
        slot: `${first.id}/give`,
        text: words,
        answer: { seen: server.task, delegateId: first.creatorId },
      }),
    states: () =>
      unsent
        .unsentTexts()
        .map(({ text, state }) => `${text}: ${state ?? "sending"}`),
    reconnect: (network: typeof server.network = "up") => {
      server.network = network;
      connectivity.observe({ kind: "browser-online" });
    },
    unsent,
  };
}

beforeEach(() => {
  server = {
    task: first,
    signedIn: ada,
    saved: [],
    keys: new Map(),
    writes: [],
    network: "up",
  };
  storage = new Map();
  const origin = "https://resolay.example.test";
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("location", { href: `${origin}/`, origin, reload: vi.fn() });
  vi.stubGlobal("fetch", vi.fn(answerTo));
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  });
});

afterEach(() => {
  closeTab();
  closeTab = () => {};
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("texts confirmed without a connection wait and go out in the order of the task", async () => {
  const tab = await openTab();
  server.network = "down";
  tab.comment("One");
  tab.title("Mend the gate");
  tab.comment("Two");
  await vi.waitFor(() =>
    expect(tab.states()).toEqual([
      "One: waiting",
      "Mend the gate: waiting",
      "Two: waiting",
    ]),
  );
  tab.reconnect();
  await vi.waitFor(() => expect(tab.states()).toEqual([]));
  expect(server.saved).toEqual([
    "comment: One",
    "title: Mend the gate",
    "comment: Two",
  ]);
  expect(storage.size).toBe(0);
});

test("a later text does not pass an earlier one that the server is still working on", async () => {
  const tab = await openTab();
  server.refuse = "idempotency-key-in-use";
  tab.comment("One");
  await vi.waitFor(() => expect(tab.states()).toEqual(["One: waiting"]));
  server.refuse = undefined;
  tab.comment("Two");
  await vi.waitFor(() => expect(server.saved).toHaveLength(2), 5000);
  expect(server.saved).toEqual(["comment: One", "comment: Two"]);
  await vi.waitFor(() => expect(tab.states()).toEqual([]));
});

test("a reload between a request and its answer sends the text again with its key, and it is saved once", async () => {
  const before = await openTab();
  server.network = "never answers";
  before.comment("One");
  await vi.waitFor(() => expect(server.saved).toEqual(["comment: One"]));
  expect(before.states()).toEqual(["One: sending"]);
  server.network = "up";
  const after = await openTab();
  await vi.waitFor(() => expect(after.states()).toEqual([]));
  const keys = server.writes.map((sent) => sent.headers.get("idempotency-key"));
  expect(keys).toEqual([keys[0], keys[0]]);
  expect(server.saved).toEqual(["comment: One"]);
});

test("a copy of the tab sends the same texts, and each is saved once", async () => {
  const tab = await openTab();
  server.network = "down";
  tab.comment("One");
  tab.title("Mend the gate");
  await vi.waitFor(() =>
    expect(tab.states()).toEqual(["One: waiting", "Mend the gate: waiting"]),
  );
  const copy = new Map(storage);
  tab.reconnect();
  await vi.waitFor(() => expect(tab.states()).toEqual([]));
  const key = server.writes[0]?.headers.get("idempotency-key");
  expect(key).toBeTruthy();
  storage = copy;
  const other = await openTab();
  await vi.waitFor(() => expect(other.states()).toEqual([]));
  const comments = server.writes.filter(({ method }) => method === "POST");
  expect(comments.map(({ headers }) => headers.get("idempotency-key"))).toEqual(
    [key, key],
  );
  expect(server.saved).toEqual(["comment: One", "title: Mend the gate"]);
});

test("a waiting text is neither shown to another person nor sent as them", async () => {
  const tab = await openTab();
  server.network = "down";
  tab.comment("One");
  await vi.waitFor(() => expect(tab.states()).toEqual(["One: waiting"]));
  server.signedIn = grace;
  server.network = "up";
  const other = await openTab(grace);
  expect(other.states()).toEqual([]);
  expect(storage.size).toBe(0);
  other.comment("From Grace");
  await vi.waitFor(() => expect(server.saved).toEqual(["comment: From Grace"]));
  expect(server.writes).toHaveLength(1);
});

test("a text of a tab that has not noticed the other person is not saved", async () => {
  const tab = await openTab();
  server.signedIn = grace;
  tab.comment("One");
  await vi.waitFor(() => expect(server.writes).toHaveLength(1));
  expect(server.saved).toEqual([]);
});

test("a title confirmed again after an answer was lost replaces the person's own title", async () => {
  const tab = await openTab();
  server.network = "loses answers";
  tab.title("Mend the gate");
  await vi.waitFor(() =>
    expect(tab.states()).toEqual(["Mend the gate: waiting"]),
  );
  tab.title("Mend both gates");
  server.network = "up";
  const after = await openTab();
  await vi.waitFor(() => expect(after.states()).toEqual([]));
  expect(server.task.title).toBe("Mend both gates");
});

test("a title that someone else changed stops with the reason, later texts go on, and it is sent again over the newer one", async () => {
  const tab = await openTab();
  server.network = "down";
  tab.title("Mend the gate");
  tab.comment("One");
  await vi.waitFor(() => expect(tab.states()[1]).toBe("One: waiting"));
  server.task = { ...first, title: "Sell the fence", version: 8 };
  tab.reconnect();
  await vi.waitFor(() =>
    expect(tab.states()).toEqual(["Mend the gate: stopped"]),
  );
  expect(tab.unsent.unsentTexts()[0]).toMatchObject({
    problem: "The title changed while you were editing.",
    running: false,
  });
  expect(server.saved).toEqual(["comment: One"]);
  const after = await openTab();
  expect(after.states()).toEqual(["Mend the gate: stopped"]);
  after.title("Mend the gate", ["Sell the fence"]);
  await vi.waitFor(() => expect(after.states()).toEqual([]));
  expect(server.task.title).toBe("Mend the gate");
});

test("a refused text stops and does not go out by itself", async () => {
  const tab = await openTab();
  server.refuse = "forbidden";
  tab.comment("One");
  await vi.waitFor(() => expect(tab.states()).toEqual(["One: stopped"]));
  server.refuse = undefined;
  tab.reconnect();
  tab.comment("Two");
  await vi.waitFor(() => expect(tab.states()).toEqual(["One: stopped"]));
  expect(server.saved).toEqual(["comment: Two"]);
  tab.comment("One", tab.unsent.unsentTexts()[0]?.id);
  await vi.waitFor(() => expect(tab.states()).toEqual([]));
  expect(server.saved).toEqual(["comment: Two", "comment: One"]);
});

test("an answer to a hand-back keeps its key and version across a reload", async () => {
  server.task = { ...first, assigneeId: null };
  const tab = await openTab();
  server.network = "loses answers";
  tab.note("Oak.");
  await vi.waitFor(() => expect(tab.states()).toEqual(["Oak.: waiting"]));
  server.network = "up";
  const after = await openTab();
  await vi.waitFor(() => expect(after.states()).toEqual([]));
  const [one, two] = server.writes.map(({ headers }) => [
    headers.get("idempotency-key"),
    headers.get("if-match"),
  ]);
  expect(two).toEqual(one);
  expect(server.saved).toEqual(["delegateId: Oak."]);
});

test("a comment tried more than a day ago waits for a decision, and later ones go on", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(at) });
  const tab = await openTab();
  server.network = "loses answers";
  tab.comment("One");
  await vi.waitFor(() => expect(tab.states()).toEqual(["One: waiting"]));
  tab.comment("Two");
  await vi.waitFor(() =>
    expect(tab.states()).toEqual(["One: waiting", "Two: waiting"]),
  );
  vi.setSystemTime(Date.parse(at) + 25 * 60 * 60 * 1000);
  server.keys.clear();
  server.network = "up";
  const after = await openTab();
  await vi.waitFor(() => expect(after.states()).toEqual(["One: stopped"]));
  expect(server.saved).toEqual(["comment: One", "comment: Two"]);
  expect(after.unsent.unsentTexts()[0]?.problem).toBe(
    "This may have been sent already. Look for it on the task before you send it again.",
  );
  after.comment("One", after.unsent.unsentTexts()[0]?.id);
  await vi.waitFor(() => expect(after.states()).toEqual([]));
  expect(server.saved).toHaveLength(3);
});

test("a comment that was refused only because the session ended is sent after more than a day", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(at) });
  const tab = await openTab();
  server.refuse = "unauthenticated";
  tab.comment("One");
  await vi.waitFor(() => expect(tab.states()).toEqual(["One: waiting"]));
  vi.setSystemTime(Date.parse(at) + 25 * 60 * 60 * 1000);
  server.refuse = undefined;
  const after = await openTab();
  await vi.waitFor(() => expect(after.states()).toEqual([]));
  expect(server.saved).toEqual(["comment: One"]);
});

test.each([502, 503, 504])(
  "a text answered with %i goes on waiting and is tried less and less often",
  async (status) => {
    vi.useFakeTimers();
    const tab = await openTab();
    server.status = status;
    tab.comment("One");
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.states()).toEqual(["One: waiting"]);
    const tries = [];
    for (const seconds of [1, 2, 4, 8, 16, 32, 60, 60]) {
      await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
      const before = server.writes.length;
      await vi.advanceTimersByTimeAsync(1);
      tries.push([before, server.writes.length]);
    }
    expect(tries).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [n, n + 1]));
    server.status = undefined;
    await vi.advanceTimersByTimeAsync(60_100);
    expect(tab.states()).toEqual([]);
    expect(server.saved).toEqual(["comment: One"]);
  },
);

test("a waiting text says when its request runs", async () => {
  const tab = await openTab();
  server.network = "down";
  tab.comment("One");
  await vi.waitFor(() => expect(tab.states()).toEqual(["One: waiting"]));
  const running = () => tab.unsent.unsentTexts()[0]?.running;
  expect(running()).toBe(false);
  tab.reconnect("never answers");
  await vi.waitFor(() => expect(server.writes).toHaveLength(1));
  expect(running()).toBe(true);
  vi.stubGlobal("navigator", { onLine: false });
  const after = await openTab();
  expect(after.unsent.unsentTexts()[0]?.running).toBe(false);
});

test("a second answer cannot replace the first answer to the same hand-back", async () => {
  const tab = await openTab();
  server.network = "down";
  tab.note("First");
  await vi.waitFor(() => expect(tab.states()).toEqual(["First: waiting"]));
  tab.note("Second");
  expect(tab.states()).toEqual(["First: waiting"]);
  tab.reconnect();
  await vi.waitFor(() => expect(tab.states()).toEqual([]));
  expect(server.saved).toEqual(["delegateId: First"]);
});
