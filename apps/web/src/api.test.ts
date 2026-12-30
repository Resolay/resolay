import {
  ActorId,
  OutcomeId,
  OutcomeNotice,
  problemCatalog,
  problemMediaType,
  problemType,
  TaskDetail,
  UpdateTask,
} from "@resolay/schema";
import { ProblemError } from "@resolay/sdk";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  apiFetch,
  editOutcomeNotices,
  holderMentionsQuery,
  inboxQuery,
  myTasksQuery,
  offlineMessage,
  outcomeNoticesQuery,
  outcomeQuery,
  saveChange,
  shouldRetry,
  showSavedTask,
  taskQuery,
  unreadInboxBadgeQuery,
  viewQuery,
  viewsQuery,
} from "./api.ts";
import { connectivity } from "./connectivity.ts";
import { resolveDisplay, storedDisplay, untouched } from "./display-options.ts";
import { savedAnswerHeader } from "./offline.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const networkError = new TypeError("Failed to fetch");

test("a failed request is retried twice while online", () => {
  vi.stubGlobal("navigator", { onLine: true });
  expect([0, 1, 2].map((count) => shouldRetry(count, networkError))).toEqual([
    true,
    true,
    false,
  ]);
});

test("a failed request is not retried while offline, so an unsaved page says so at once", () => {
  vi.stubGlobal("navigator", { onLine: false });
  expect(shouldRetry(0, networkError)).toBe(false);
});

test("a client error is not retried", () => {
  vi.stubGlobal("navigator", { onLine: true });
  const notFound = new ProblemError({
    type: "about:blank",
    title: "Not found",
    status: 404,
    code: "not-found",
  });
  expect(shouldRetry(0, notFound)).toBe(false);
});

describe("apiFetch", () => {
  const origin = "https://resolay.example.test";
  const tasksUrl = "/api/v1/tasks?assignee=me";
  const comment = { method: "POST", body: "{}" };

  function inABrowser({ onLine = true, controlled = true } = {}) {
    vi.stubGlobal("navigator", {
      onLine,
      serviceWorker: { controller: controlled ? {} : null },
    });
    vi.stubGlobal("location", { href: `${origin}/`, origin });
  }

  function theWorkerIsReplaced() {
    vi.stubGlobal("navigator", {
      onLine: true,
      serviceWorker: { controller: {} },
    });
  }

  function theNetwork(answer: () => Promise<Response>) {
    const send = vi.fn(answer);
    vi.stubGlobal("fetch", send);
    return send;
  }

  const answers = (status: number, headers: HeadersInit = {}) =>
    theNetwork(async () => new Response(null, { status, headers }));
  const fails = () =>
    theNetwork(() => Promise.reject(new TypeError("Failed to fetch")));

  afterEach(async () => {
    inABrowser();
    answers(200);
    await apiFetch("/api/v1/instance");
  });

  test("a write is not sent while navigator.onLine is false, and fails with the offline message", async () => {
    inABrowser({ onLine: false });
    const send = answers(201);
    await expect(apiFetch(tasksUrl, comment)).rejects.toThrow(offlineMessage);
    expect(send).not.toHaveBeenCalled();
  });

  test.each(["<html>Sign in</html>", '{"data":['])(
    "a saved view response that is not JSON does not ask for a reload: %s",
    async (body) => {
      inABrowser();
      const show = vi.fn();
      vi.stubGlobal("document", {
        getElementById: () => ({ removeAttribute: show }),
      });
      theNetwork(async () => new Response(body));
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      await expect(client.fetchQuery(viewsQuery())).rejects.toThrow();
      expect(show).not.toHaveBeenCalled();
    },
  );

  test("saved views are not asked for while navigator.onLine is false, and are asked for again after that", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, networkMode: "always" } },
    });
    const read = () =>
      Promise.allSettled([
        client.fetchQuery(viewsQuery()),
        client.fetchQuery(viewQuery("a")),
      ]);
    inABrowser({ onLine: false });
    const send = answers(500);
    const failed = { status: "rejected", reason: expect.any(TypeError) };
    expect(await read()).toEqual([failed, failed]);
    expect(send).not.toHaveBeenCalled();
    inABrowser();
    await read();
    expect(send).toHaveBeenCalledTimes(2);
  });

  test("a write whose fetch fails at the network level fails with the offline message, and the next write is not sent", async () => {
    inABrowser();
    const send = fails();
    await expect(apiFetch(tasksUrl, comment)).rejects.toThrow(offlineMessage);
    expect(connectivity.current()).toBe("offline");
    await expect(apiFetch(tasksUrl, comment)).rejects.toThrow(offlineMessage);
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("a read whose fetch fails at the network level fails with the browser's error, counts as offline, and is not retried", async () => {
    inABrowser();
    fails();
    const failure = await apiFetch(tasksUrl).catch((error) => error);
    expect(failure).toBeInstanceOf(TypeError);
    expect(connectivity.current()).toBe("offline");
    expect(shouldRetry(0, failure)).toBe(false);
  });

  test("a read is still sent after a network failure, and any answer from the network ends the offline state", async () => {
    inABrowser();
    fails();
    await apiFetch(tasksUrl).catch(() => {});
    const send = answers(404);
    await apiFetch(tasksUrl);
    expect(send).toHaveBeenCalledTimes(1);
    expect(connectivity.current()).toBe("online");
  });

  test("a request that fails after a later request got an answer from the network does not count as offline", async () => {
    inABrowser();
    let failTheSlowRequest = (_: TypeError) => {};
    theNetwork(
      () =>
        new Promise<Response>((_, reject) => {
          failTheSlowRequest = reject;
        }),
    );
    const slow = apiFetch(tasksUrl).catch((error) => error);
    answers(200);
    await apiFetch(tasksUrl);
    failTheSlowRequest(new TypeError("Failed to fetch"));
    expect(await slow).toBeInstanceOf(TypeError);
    expect(connectivity.current()).toBe("online");
  });

  test("an aborted request is not a network failure", async () => {
    inABrowser();
    theNetwork(() =>
      Promise.reject(new DOMException("The request was aborted", "AbortError")),
    );
    await expect(apiFetch(tasksUrl)).rejects.toThrow("The request was aborted");
    expect(connectivity.current()).toBe("online");
  });

  test("a saved answer the worker served after a network failure counts as offline", async () => {
    inABrowser();
    answers(200, { [savedAnswerHeader]: "network" });
    await apiFetch(tasksUrl);
    expect(connectivity.current()).toBe("offline");
  });

  test("a saved answer the worker served after a 5xx counts as server-not-responding, writes are still sent, and a non-5xx answer ends it", async () => {
    inABrowser();
    answers(200, { [savedAnswerHeader]: "server" });
    await apiFetch(tasksUrl);
    expect(connectivity.current()).toBe("server-not-responding");
    const send = answers(503);
    await apiFetch(tasksUrl, comment);
    expect(send).toHaveBeenCalledTimes(1);
    expect(connectivity.current()).toBe("server-not-responding");
    answers(201);
    await apiFetch(tasksUrl, comment);
    expect(connectivity.current()).toBe("online");
  });

  test.each<[string, RequestInfo, RequestInit, boolean]>([
    ["on a route the worker does not save", "/api/v1/me/tokens", {}, true],
    ["on a write", tasksUrl, comment, true],
    ["on a page no worker controls", tasksUrl, {}, false],
    [
      "on another origin",
      "https://other.example.test/api/v1/tasks?assignee=me",
      {},
      true,
    ],
    [
      "on a write given as a Request",
      new Request(`${origin}${tasksUrl}`, comment),
      {},
      true,
    ],
    [
      "on a Request that carries an authorization header",
      new Request(`${origin}${tasksUrl}`, {
        headers: { authorization: "Bearer token" },
      }),
      {},
      true,
    ],
    [
      "when init turns a Request into a write",
      new Request(`${origin}${tasksUrl}`),
      comment,
      true,
    ],
  ])(
    "the saved answer header is ignored %s",
    async (_, input, init, controlled) => {
      inABrowser({ controlled });
      answers(200, { [savedAnswerHeader]: "network" });
      await apiFetch(input, init);
      expect(connectivity.current()).toBe("online");
    },
  );

  test("the saved answer header is ignored when another worker took control of the page during the request", async () => {
    inABrowser();
    theNetwork(async () => {
      theWorkerIsReplaced();
      return new Response(null, {
        headers: { [savedAnswerHeader]: "network" },
      });
    });
    await apiFetch(tasksUrl);
    expect(connectivity.current()).toBe("online");
  });

  test("the saved answer header counts on a Request whose own method and headers the worker saves", async () => {
    inABrowser();
    answers(200, { [savedAnswerHeader]: "server" });
    await apiFetch(new Request(`${origin}${tasksUrl}`));
    expect(connectivity.current()).toBe("server-not-responding");
  });

  test("a write given as a Request is not sent while offline", async () => {
    inABrowser({ onLine: false });
    const send = answers(201);
    await expect(
      apiFetch(new Request(`${origin}${tasksUrl}`, comment)),
    ).rejects.toThrow(offlineMessage);
    expect(send).not.toHaveBeenCalled();
  });

  test("init's GET overrides a Request's write method, so the read is sent while offline", async () => {
    inABrowser({ onLine: false });
    const send = answers(200);
    await apiFetch(new Request(`${origin}${tasksUrl}`, { method: "POST" }), {
      method: "GET",
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("a Request whose body was already read is sent with the body init gives it", async () => {
    inABrowser();
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      sent.push(`${request.method} ${await request.text()}`);
      return new Response(null, { status: 201 });
    });
    const alreadyRead = new Request(`${origin}${tasksUrl}`, comment);
    await alreadyRead.text();
    await apiFetch(alreadyRead, { body: '{"title":"Pack the tent"}' });
    expect(sent).toEqual(['POST {"title":"Pack the tent"}']);
  });

  test("a relative URL is sent as one request on the page's origin, with init's method, headers and body", async () => {
    inABrowser();
    const sent: Request[] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      sent.push(request);
      return new Response(null, { status: 201 });
    });
    await apiFetch(tasksUrl, { ...comment, headers: { "if-match": '"7"' } });
    const [request] = sent;
    expect(sent).toHaveLength(1);
    expect(request?.url).toBe(`${origin}${tasksUrl}`);
    expect(request?.method).toBe("POST");
    expect(request?.headers.get("if-match")).toBe('"7"');
    expect(await request?.text()).toBe("{}");
  });

  test("a file upload keeps its multipart body on the regular connection", async () => {
    inABrowser();
    const body = new FormData();
    body.set("file", new File(["a map"], "map.txt"));
    const send = vi.fn(async (request: Request) => {
      expect(request.keepalive).toBe(false);
      const file = (await request.formData()).get("file");
      expect(file).toBeInstanceOf(File);
      expect(await (file as File).text()).toBe("a map");
      return new Response(null, { status: 201 });
    });
    vi.stubGlobal("fetch", send);
    await apiFetch(tasksUrl, { method: "POST", body });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("a request that cannot be built, such as a GET with a body, fails before it is sent and is not a network failure", async () => {
    inABrowser();
    const send = answers(200);
    await expect(
      apiFetch(tasksUrl, { method: "GET", body: "{}" }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(send).not.toHaveBeenCalled();
    expect(connectivity.current()).toBe("online");
  });

  test("a request aborted through its signal is not a network failure, whatever the abort reason is", async () => {
    inABrowser();
    const aborting = new AbortController();
    const reason = new TypeError("Left the page");
    theNetwork(() => {
      aborting.abort(reason);
      return Promise.reject(reason);
    });
    await expect(apiFetch(tasksUrl, { signal: aborting.signal })).rejects.toBe(
      reason,
    );
    expect(connectivity.current()).toBe("online");
  });

  const refusedAs = (slug: "session-user-changed" | "name-taken") =>
    Response.json(
      { type: problemType(slug), ...problemCatalog[slug] },
      { status: 409, headers: { "content-type": problemMediaType } },
    );

  test.each([
    ["names another conflict", () => refusedAs("name-taken")],
    ["carries no problem", () => new Response("Conflict", { status: 409 })],
  ])(
    "a 409 that %s is returned without asking who is signed in",
    async (_, conflict) => {
      inABrowser();
      const send = theNetwork(async () => conflict());
      expect((await apiFetch(tasksUrl, comment)).status).toBe(409);
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  test("a refusal for another person is returned when the request is aborted while /me is asked", async () => {
    inABrowser();
    const aborting = new AbortController();
    const asked: string[] = [];
    vi.stubGlobal("fetch", ({ url, signal }: Request) => {
      asked.push(new URL(url).pathname);
      if (asked.length === 1) {
        return Promise.resolve(refusedAs("session-user-changed"));
      }
      queueMicrotask(() => aborting.abort());
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    });
    const answer = await apiFetch(tasksUrl, { signal: aborting.signal });
    expect(answer.status).toBe(409);
    expect(asked).toEqual(["/api/v1/tasks", "/api/v1/me"]);
  });

  test("a saved answer that arrives after a later request got an answer from the network does not count as offline", async () => {
    inABrowser();
    let answerTheSlowRequest = (_: Response) => {};
    theNetwork(
      () =>
        new Promise<Response>((resolve) => {
          answerTheSlowRequest = resolve;
        }),
    );
    const slow = apiFetch(tasksUrl);
    answers(200);
    await apiFetch(tasksUrl);
    answerTheSlowRequest(
      new Response(null, { headers: { [savedAnswerHeader]: "network" } }),
    );
    await slow;
    expect(connectivity.current()).toBe("online");
  });
});

function stubTwoPages(): string[] {
  const requested: string[] = [];
  vi.stubGlobal("location", {
    href: "https://resolay.example.test/",
    origin: "https://resolay.example.test",
  });
  vi.stubGlobal("fetch", async (request: Request) => {
    const { pathname, search } = new URL(request.url);
    requested.push(`${pathname}${search}`);
    return Response.json({
      data: [],
      nextCursor: search.includes("cursor=") ? null : "next",
    });
  });
  return requested;
}

test("the unread badge asks for one page of 100 and shows 99+ without following the next page", async () => {
  const requested = stubTwoPages();

  const badge = await new QueryClient().fetchQuery(unreadInboxBadgeQuery);

  expect(badge).toBe("99+");
  expect(requested).toEqual([
    "/api/v1/notifications?unreadOnly=true&limit=100",
  ]);
});

test("the mentions ask only for the groups that have one, on every page", async () => {
  const requested = stubTwoPages();

  await new QueryClient().fetchQuery(holderMentionsQuery);

  const path =
    "/api/v1/notifications?unreadOnly=true&holderMentionOnly=true&limit=200";
  expect(requested).toEqual([path, `${path}&cursor=next`]);
});

const id = (last: number) =>
  `01960000-0000-7000-8000-${String(last).padStart(12, "0")}`;
const seen = TaskDetail.parse({
  id: id(1),
  identifier: "ENG-16",
  projectId: id(2),
  number: 16,
  title: "Mend the fence",
  description: "",
  statusId: id(3),
  priority: 0,
  assigneeId: id(4),
  delegateId: null,
  holderId: id(4),
  parentId: null,
  labelIds: [id(5)],
  dueOn: null,
  outcomeId: null,
  creatorId: id(4),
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
  createdAt: "2026-12-25T10:00:00.000Z",
  updatedAt: "2026-12-25T10:00:00.000Z",
  completedAt: null,
  canceledAt: null,
  archivedAt: null,
  graph: {
    nodes: [],
    edges: [{ kind: "blocks", from: id(6), to: id(1) }],
    truncated: false,
  },
});

test("My tasks still lists every task when the hand-off notes cannot be read", async () => {
  const listed = (number: number) => ({
    ...seen,
    id: id(number),
    identifier: `ENG-${number}`,
    number,
    updatedAt: `2026-01-0${number}T00:00:00.000Z`,
  });
  const [held, lent] = [listed(2), listed(1)];
  vi.stubGlobal("location", {
    href: "https://resolay.example.test/",
    origin: "https://resolay.example.test",
  });
  const requested: string[] = [];
  vi.stubGlobal("fetch", async ({ url }: Request) => {
    const { searchParams } = new URL(url);
    requested.push(searchParams.get("handoffLine") ?? "none");
    if (searchParams.has("handoffLine")) throw new TypeError("Failed to fetch");
    const only = searchParams.has("assignee") ? held : lent;
    return Response.json({ data: [only], nextCursor: null });
  });
  const display = resolveDisplay("myTasks", storedDisplay([]), untouched);
  const tasks = await new QueryClient().fetchQuery({
    ...myTasksQuery("assigneeOrDelegate", display),
    retry: false,
  });
  expect(tasks.map(({ identifier }) => identifier).sort()).toEqual([
    "ENG-1",
    "ENG-2",
  ]);
  expect(requested.sort()).toEqual(["none", "none", "true"]);
});

test("unreadInboxBadgeQuery invalidates the held inbox list only when the unread count changes, and never the mentions", async () => {
  vi.stubGlobal("location", {
    href: "https://resolay.example.test/",
    origin: "https://resolay.example.test",
  });
  const notice = {
    id: "01960000-0000-7000-8000-000000000001",
    type: "taskAssignedToYou",
    category: "assignments",
    inboxTab: "priority",
    createdAt: "2026-12-25T10:00:00.000Z",
    readAt: null,
    snoozedUntilAt: null,
    archivedAt: null,
    emailedAt: null,
    actor: null,
    comment: null,
    pullRequest: null,
    task: {
      id: "01960000-0000-7000-8000-000000000002",
      identifier: "ENG-1",
      title: "Sign the lease",
      priority: 0,
      statusType: "unstarted",
      holderId: null,
      isBlocked: false,
      parentId: null,
      projectId: "01960000-0000-7000-8000-000000000004",
      teamId: "01960000-0000-7000-8000-000000000004",
      assigneeId: null,
      delegateId: null,
    },
  };
  let unread = [notice];
  vi.stubGlobal("fetch", async () =>
    Response.json({ data: unread, nextCursor: null }),
  );

  const client = new QueryClient();
  await client.fetchQuery(inboxQuery);

  await client.fetchQuery(unreadInboxBadgeQuery);
  expect(client.getQueryState(inboxQuery.queryKey)?.isInvalidated).toBe(false);

  unread = [notice, { ...notice, id: "01960000-0000-7000-8000-000000000005" }];
  await client.fetchQuery(unreadInboxBadgeQuery);
  expect(client.getQueryState(inboxQuery.queryKey)?.isInvalidated).toBe(true);

  await client.fetchQuery(holderMentionsQuery);
  unread = [];
  await client.fetchQuery(unreadInboxBadgeQuery);
  expect(client.getQueryState(holderMentionsQuery.queryKey)).toMatchObject({
    isInvalidated: false,
  });
});

describe("saveChange", () => {
  const graphWith = (...edges: object[]) => ({
    graph: { ...seen.graph, edges: [...(seen.graph?.edges ?? []), ...edges] },
  });

  function serverWith(meanwhile: object, { changesAgain = false } = {}) {
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("location", { href: "https://resolay.example.test/" });
    let stored = { ...seen, ...meanwhile, version: 8 };
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      const { method, headers } = request;
      const sent = headers.get("if-match");
      requests.push(sent ? `${method} ${sent}` : method);
      if (method === "GET") {
        const answer = Response.json(stored);
        if (changesAgain) stored = { ...stored, version: stored.version + 1 };
        return answer;
      }
      if (sent === `"${stored.version}"`)
        return Response.json({ task: stored, change: null });
      return Response.json(
        {
          type: problemType("precondition-failed"),
          title: "Changed",
          status: 412,
          version: stored.version,
        },
        { status: 412, headers: { "content-type": problemMediaType } },
      );
    });
    return requests;
  }
  const change = (body: object) => saveChange(seen, UpdateTask.parse(body));
  const refused = { status: 412, slug: "precondition-failed" };
  const repeated = ['PATCH "7"', "GET", 'PATCH "8"'];

  test.each([
    ["status", { statusId: id(9) }, { priority: 1 }],
    ["priority", { priority: 2 }, { statusId: id(9) }],
    ["due date", { dueOn: "2027-01-02" }, { priority: 1 }],
    ["project", { outcomeId: id(9) }, { priority: 1 }],
    ["parent", { parentId: "ENG-9" }, { priority: 1 }],
    ["labels", { labelIds: [] }, { priority: 1 }],
    ["assignee", { assigneeId: null }, { priority: 1 }],
    ["delegate", { delegateId: id(9), handoffNote: "Yours" }, { priority: 1 }],
    ["blocker", { blockedBy: ["ENG-9"] }, { priority: 1 }],
    ["removed blocker", { removeBlockedBy: [id(6)] }, { priority: 1 }],
    ["blocked task", { blocks: ["ENG-9"] }, { priority: 1 }],
    ["removed blocked task", { removeBlocks: ["ENG-9"] }, { priority: 1 }],
    [
      "blocker, with a new sub-task",
      { blockedBy: ["ENG-9"] },
      graphWith({ kind: "parent", from: id(1), to: id(9) }),
    ],
  ])(
    "a change of the %s is sent once more with the new version when someone else changed another field",
    async (_, body, meanwhile) => {
      const requests = serverWith(meanwhile);
      await expect(change(body)).resolves.toMatchObject({ repeated: true });
      expect(requests).toEqual(repeated);
    },
  );

  test.each([
    ["another label", [id(5), id(8)], repeated],
    ["the chosen label", [id(5), id(9)], repeated.slice(0, 2)],
    ["a label of its group", [id(7)], repeated.slice(0, 2)],
  ])(
    "a choice of one label is sent once more only when the label and its group are as before, here with a change of %s",
    async (_, labelIds, expected) => {
      const requests = serverWith({ labelIds });
      const choose = (task: { labelIds: string[] }) => {
        const others = task.labelIds.filter((each) => each !== id(5));
        return UpdateTask.parse({ labelIds: [...others, id(9)] });
      };
      await saveChange(seen, choose(seen), choose).catch(() => null);
      expect(requests).toEqual(expected);
    },
  );

  const edge = graphWith({ kind: "blocks", from: id(9), to: id(1) });
  test.each([
    ["status", { statusId: id(9) }, { statusId: id(8) }],
    ["priority", { priority: 2 }, { priority: 1 }],
    ["due date", { dueOn: "2027-01-02" }, { dueOn: "2027-01-03" }],
    ["project", { outcomeId: id(9) }, { outcomeId: id(8) }],
    ["parent", { parentId: "ENG-9" }, { parentId: id(8) }],
    ["labels", { labelIds: [] }, { labelIds: [id(5), id(8)] }],
    ["assignee", { assigneeId: null }, { assigneeId: id(8) }],
    ["delegate of a new assignee", { delegateId: id(9) }, { assigneeId: null }],
    ["assignee of a new delegate", { assigneeId: null }, { delegateId: id(8) }],
    ["blocker", { blockedBy: ["ENG-9"] }, edge],
    ["removed blocker", { removeBlockedBy: [id(6)] }, edge],
    ["blocked task", { blocks: ["ENG-9"] }, edge],
    ["removed blocked task", { removeBlocks: ["ENG-9"] }, edge],
    ["status and priority", { statusId: id(9), priority: 2 }, { priority: 1 }],
    [
      "status of an archived task",
      { statusId: id(9) },
      { archivedAt: "2026-12-25T11:00:00.000Z" },
    ],
    ["status in a new team", { statusId: id(9) }, { projectId: id(8) }],
  ])(
    "a change of the %s is refused and not sent again when that changed meanwhile",
    async (_, body, meanwhile) => {
      const requests = serverWith(meanwhile);
      await expect(change(body)).rejects.toMatchObject(refused);
      expect(requests).toEqual(['PATCH "7"', "GET"]);
    },
  );

  test.each([
    { title: "Paint the fence" },
    { description: "White." },
    { projectId: id(9) },
    { removePullRequests: ["https://github.com/acme/web/pull/128"] },
  ])("a refused change of %o is not sent again", async (body) => {
    const requests = serverWith({ priority: 1 });
    await expect(change(body)).rejects.toMatchObject(refused);
    expect(requests).toEqual(['PATCH "7"']);
  });

  test("a blocker is not sent again when the page does not show every related task", async () => {
    const requests = serverWith({ priority: 1 });
    const graph = { nodes: [], edges: [], truncated: true };
    await expect(
      saveChange({ ...seen, graph }, UpdateTask.parse({ blocks: ["ENG-9"] })),
    ).rejects.toMatchObject(refused);
    expect(requests).toEqual(['PATCH "7"']);
  });

  test("a change of a task that was archived before is sent once more", async () => {
    const archived = { ...seen, archivedAt: "2026-12-25T09:00:00.000Z" };
    const requests = serverWith({ ...archived, priority: 1 });
    await expect(
      saveChange(archived, UpdateTask.parse({ statusId: id(9) })),
    ).resolves.toMatchObject({ repeated: true });
    expect(requests).toEqual(repeated);
  });

  test("a saved task does not replace a newer shown one, and the projects before and after it are read again", () => {
    const client = new QueryClient();
    const session = { userId: seen.creatorId, isCurrent: () => true };
    const { queryKey } = taskQuery(seen.identifier);
    const [from, to] = [OutcomeId.parse(id(8)), OutcomeId.parse(id(9))];
    const progress = [from, to].map(
      (outcome) => outcomeQuery(session.userId, outcome).queryKey,
    );
    for (const key of progress) client.setQueryData(key, {} as never);
    client.setQueryData(queryKey, { ...seen, version: 9 });
    showSavedTask(client, { ...seen, version: 8, outcomeId: to }, session, {
      ...seen,
      outcomeId: from,
    });
    expect(client.getQueryData(queryKey)?.version).toBe(9);
    expect(
      progress.map((key) => client.getQueryState(key)?.isInvalidated),
    ).toEqual([true, true]);
    showSavedTask(client, { ...seen, version: 10 }, session);
    expect(client.getQueryData(queryKey)?.version).toBe(10);
  });

  test("a second refusal is final", async () => {
    const requests = serverWith({ priority: 1 }, { changesAgain: true });
    await expect(change({ statusId: id(9) })).rejects.toMatchObject(refused);
    expect(requests).toEqual(repeated);
  });

  test("a priority write whose answer is lost keeps a later choice of the original priority", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("location", { href: "https://resolay.example.test/" });
    let current = { ...seen };
    let loseAnswer = true;
    let saved: { key: string | null; task: typeof seen } | undefined;
    vi.stubGlobal("fetch", async (request: Request) => {
      if (new URL(request.url).pathname.endsWith("/me"))
        return Response.json({});
      if (request.method === "GET") return Response.json(current);
      const key = request.headers.get("idempotency-key");
      if (key && key === saved?.key) {
        if (loseAnswer) throw new TypeError("Failed to fetch");
        return Response.json({ task: saved.task, change: null });
      }
      if (request.headers.get("if-match") !== `"${current.version}"`)
        return Response.json(
          {
            ...refused,
            type: problemType("precondition-failed"),
            title: "Changed",
          },
          { status: 412, headers: { "content-type": problemMediaType } },
        );
      const { priority } = UpdateTask.parse(await request.json());
      current = {
        ...current,
        priority: priority ?? current.priority,
        version: current.version + 1,
      };
      const task = current;
      if (!saved) {
        saved = { key, task };
        current = {
          ...task,
          priority: seen.priority,
          version: task.version + 1,
        };
        throw new TypeError("Failed to fetch");
      }
      return Response.json({ task, change: null });
    });
    const body = { priority: 2 };
    await expect(change(body)).rejects.toThrow();
    loseAnswer = false;
    await apiFetch("/api/v1/me");
    await expect(change(body)).resolves.toMatchObject({
      repeated: false,
      task: { priority: 2, version: 8 },
    });
    expect(current).toMatchObject({ priority: seen.priority, version: 9 });
  });

  test("a delegation whose answer is lost repeats with the same idempotency key, also on a later try after both fail", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("location", { href: "https://resolay.example.test/" });
    const keys: (string | null)[] = [];
    const versions: (string | null)[] = [];
    const replayed = new Map<string, object>();
    let current = { ...seen };
    let fails = 2;
    vi.stubGlobal("fetch", async (request: Request) => {
      if (new URL(request.url).pathname.endsWith("/me"))
        return Response.json({});
      if (request.method === "GET") return Response.json(current);
      const key = request.headers.get("idempotency-key");
      const match = request.headers.get("if-match");
      keys.push(key);
      versions.push(match);
      const saved = (key && replayed.get(key)) ?? null;
      if (!saved) {
        if (match !== `"${current.version}"`)
          return Response.json(refused, {
            status: 412,
            headers: { "content-type": problemMediaType },
          });
        const body = UpdateTask.parse(await request.json());
        current = {
          ...current,
          delegateId: body.delegateId ?? null,
          version: current.version + 1,
        };
        if (key) replayed.set(key, { task: current, change: null });
      }
      if (fails > 0) {
        fails -= 1;
        throw new TypeError("Failed to fetch");
      }
      return Response.json(saved ?? { task: current, change: null });
    });
    const body = { delegateId: id(9), handoffNote: "Check logs" };
    await expect(change(body)).rejects.toThrow(
      "The change could not be confirmed.",
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(versions).toEqual(['"7"', '"7"']);

    await apiFetch("/api/v1/me");
    await expect(change(body)).resolves.toMatchObject({
      repeated: false,
      task: { version: 8 },
    });
    expect(keys).toHaveLength(3);
    expect(keys[2]).toBe(keys[0]);
    expect(versions[2]).toBe('"7"');

    const delegateId = ActorId.parse(id(8));
    await expect(
      saveChange(current, { delegateId, handoffNote: "Next step" }),
    ).resolves.toMatchObject({
      repeated: false,
      task: { version: 9, delegateId },
    });
    expect(keys).toHaveLength(4);
    expect(keys[3]).not.toBe(keys[0]);
    expect(versions[3]).toBe('"8"');
  });
});

describe("outcomeNoticesQuery", () => {
  const sampleNotice = OutcomeNotice.parse({
    id: id(11),
    kind: "mention",
    createdAt: "2026-12-25T10:00:00.000Z",
    readAt: null,
    archivedAt: null,
    outcome: { id: id(12), name: "Launch" },
    update: {
      id: id(13),
      health: "onTrack",
      author: null,
      excerpt: "All green",
      text: "All green",
    },
  });

  test("returns an empty list when the server answers 404, and throws on 500", async () => {
    vi.stubGlobal("location", {
      href: "https://resolay.example.test/inbox",
      origin: "https://resolay.example.test",
    });
    vi.stubGlobal("fetch", async () =>
      Response.json(
        { type: problemType("not-found"), title: "Not found", status: 404 },
        { status: 404, headers: { "content-type": problemMediaType } },
      ),
    );
    expect(await new QueryClient().fetchQuery(outcomeNoticesQuery)).toEqual([]);

    vi.stubGlobal("fetch", async () =>
      Response.json(
        { type: problemType("internal"), title: "Error", status: 500 },
        { status: 500, headers: { "content-type": problemMediaType } },
      ),
    );
    await expect(
      new QueryClient().fetchQuery(outcomeNoticesQuery),
    ).rejects.toThrow();
  });

  test("editOutcomeNotices keeps pending optimistic updates across an in-flight read", async () => {
    vi.stubGlobal("location", {
      href: "https://resolay.example.test/inbox",
      origin: "https://resolay.example.test",
    });
    const release = Promise.withResolvers<void>();
    vi.stubGlobal("fetch", async () => {
      await release.promise;
      return Response.json({ data: [sampleNotice] });
    });
    const client = new QueryClient();
    client.setQueryData(outcomeNoticesQuery.queryKey, [sampleNotice]);
    const reading = client.fetchQuery(outcomeNoticesQuery);
    const settle = editOutcomeNotices(client, (items) =>
      items.map((each) => ({ ...each, readAt: "2026-12-25T11:00:00.000Z" })),
    );
    release.resolve();
    const fetched = await reading;
    expect(fetched[0]?.readAt).toBe("2026-12-25T11:00:00.000Z");
    settle(true);
    expect(client.getQueryData(outcomeNoticesQuery.queryKey)?.[0]?.readAt).toBe(
      "2026-12-25T11:00:00.000Z",
    );
  });
});
