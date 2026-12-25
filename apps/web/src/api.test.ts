import { problemCatalog, problemMediaType, problemType } from "@resolay/schema";
import { ProblemError } from "@resolay/sdk";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  apiFetch,
  inboxQuery,
  offlineMessage,
  shouldRetry,
  unreadInboxBadgeQuery,
} from "./api.ts";
import { connectivity } from "./connectivity.ts";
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
  const tasksUrl = "/api/v1/tasks?holder=me";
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
      "https://other.example.test/api/v1/tasks?holder=me",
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

test("the unread badge asks for one page of 100 and shows 99+ without following the next page", async () => {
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

  const badge = await new QueryClient().fetchQuery(unreadInboxBadgeQuery);

  expect(badge).toBe("99+");
  expect(requested).toEqual([
    "/api/v1/notifications?unreadOnly=true&limit=100",
  ]);
});

test("unreadInboxBadgeQuery invalidates the held inbox list only when the unread count changes, and shares a read of it already under way", async () => {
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

  const { promise: loaded, resolve: load } = Promise.withResolvers<void>();
  let listReads = 0;
  vi.stubGlobal("fetch", async ({ url }: Request) => {
    if (url.includes("includeSnoozed")) {
      listReads += 1;
      await loaded;
    }
    return Response.json({ data: unread, nextCursor: null });
  });
  const leave = new QueryObserver(client, inboxQuery).subscribe(() => {});
  await client.fetchQuery(unreadInboxBadgeQuery);
  load();
  await expect
    .poll(() => client.getQueryData(inboxQuery.queryKey))
    .toHaveLength(2);
  leave();
  expect(listReads).toBe(1);
});
