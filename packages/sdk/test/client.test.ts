import {
  archiveNotificationRoute,
  archiveReadNotificationsRoute,
  createInitiativeRoute,
  createTaskRoute,
  createViewPreferencesRoute,
  deleteDependencyRoute,
  deleteViewPreferencesRoute,
  getNotificationSettingsRoute,
  getTaskGraphRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  listAgentTasksRoute,
  listNotificationsRoute,
  listOutcomesRoute,
  listProjectsRoute,
  listTaskSubscribersRoute,
  listTasksRoute,
  listTeamsRoute,
  listViewPreferencesRoute,
  loginRoute,
  logoutRoute,
  meRoute,
  type Notification,
  type NotificationSettings,
  readAllNotificationsRoute,
  reorderTaskRoute,
  rotateAgentSecretRoute,
  type Scope,
  subscribeToTaskRoute,
  type Task,
  type User,
  unsubscribeFromTaskRoute,
  updateNotificationRoute,
  updateNotificationSettingsRoute,
  updateProjectRoute,
  updateTaskRoute,
  updateViewPreferencesRoute,
  type ViewPreferences,
} from "@resolay/schema";
import { afterEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import {
  type ClientOptions,
  createClient,
  isHiddenTask,
  isProblem,
  OAuthTokenError,
  ProblemError,
} from "../src/index.ts";

type Sent = { url: string; method: string; headers: Headers; body: unknown };

function fakeServer(...responses: Response[]) {
  const sent: Sent[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    sent.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const response = responses.shift();
    if (!response) throw new Error("no response left");
    expect(init?.credentials).toBe("include");
    return response;
  };
  return { sent, fetch };
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status });
}

function problem(body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status: Number(body.status),
    headers: { "content-type": "application/problem+json" },
  });
}

const ids = {
  actor: "0190f6a0-0000-7000-8000-000000000001",
  project: "0190f6a0-0000-7000-8000-000000000002",
  status: "0190f6a0-0000-7000-8000-000000000003",
  task: "0190f6a0-0000-7000-8000-000000000004",
  agent: "0190f6a0-0000-7000-8000-000000000005",
  token: "0190f6a0-0000-7000-8000-000000000006",
  notification: "0190f6a0-0000-7000-8000-000000000007",
  viewPreferences: "0190f6a0-0000-7000-8000-000000000008",
  view: "0190f6a0-0000-7000-8000-00000000000a",
};
const at = "2026-12-06T10:00:00.000Z";

const user = {
  id: ids.actor,
  kind: "human",
  handle: "ada",
  displayName: "Ada",
  email: "ada@example.test",
  role: "admin",
  workspaceRole: "owner",
  breakGlass: true,
  createdAt: at,
  deactivatedAt: null,
};

const me = {
  ...user,
  scopes: ["read", "admin"],
  projects: [],
  session: null,
  hasPassword: true,
};

function task(number: number) {
  return {
    id: ids.task,
    identifier: `ENG-${number}`,
    projectId: ids.project,
    number,
    title: `Task ${number}`,
    description: "",
    statusId: ids.status,
    priority: 2,
    assigneeId: null,
    delegateId: ids.actor,
    parentId: null,
    labelIds: [],
    dueOn: null,
    holderId: ids.actor,
    creatorId: ids.actor,
    isBlocked: false,
    childCounts: {
      triage: 0,
      backlog: 0,
      unstarted: 0,
      started: 0,
      completed: 0,
      canceled: 0,
    },
    version: 1,
    createdAt: at,
    updatedAt: at,
    completedAt: null,
    canceledAt: null,
    archivedAt: null,
  };
}

const proxyHeaders = {
  "cf-access-client-id": "id.access",
  "cf-access-client-secret": "proxy-secret",
};

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("request", () => {
  test("fills path parameters and the query, and parses the body with the route's schema", async () => {
    const server = fakeServer(json(task(7)));
    const client = createClient({
      baseUrl: "https://resolay.example.test",
      fetch: server.fetch,
    });

    const found = await client.request(getTaskRoute, {
      params: { ref: "ENG-7" },
      query: { include: "relay,graph" },
    });

    expect(found.identifier).toBe("ENG-7");
    expectTypeOf(found.id).toEqualTypeOf<Task["id"]>();
    expect(server.sent).toMatchObject([
      {
        method: "GET",
        url: "https://resolay.example.test/api/v1/tasks/ENG-7?include=relay%2Cgraph",
      },
    ]);
    expect(server.sent[0]?.headers.has("idempotency-key")).toBe(false);
  });

  test("repeats the state filter for each requested project state", async () => {
    const server = fakeServer(json({ data: [], nextCursor: null }));
    await createClient({ fetch: server.fetch }).request(listOutcomesRoute, {
      query: { state: ["planned", "started"] },
    });
    expect(server.sent[0]?.url).toBe(
      "/api/v1/outcomes?state=planned&state=started",
    );
  });

  test("leaves out query values that are undefined", async () => {
    const server = fakeServer(json({ data: [], nextCursor: null }));
    await createClient({ fetch: server.fetch }).request(listTasksRoute, {
      query: { holder: "me", open: "true", project: undefined },
    });
    expect(server.sent[0]?.url).toBe("/api/v1/tasks?holder=me&open=true");
  });

  test("an updatedAfter with a UTC offset is sent with its offset sign percent-encoded", async () => {
    const server = fakeServer(json({ data: [], nextCursor: null }));
    await createClient({ fetch: server.fetch }).request(listTasksRoute, {
      query: { updatedAfter: "2026-12-09T09:00:00.000+09:00" },
    });
    expect(server.sent[0]?.url).toBe(
      "/api/v1/tasks?updatedAfter=2026-12-09T09%3A00%3A00.000%2B09%3A00",
    );
  });

  test("a base URL with trailing slashes reaches the same path", async () => {
    const server = fakeServer(json({ data: [], nextCursor: null }));
    await createClient({
      baseUrl: "https://resolay.example.test//",
      fetch: server.fetch,
    }).request(listTasksRoute, {});
    expect(server.sent[0]?.url).toBe(
      "https://resolay.example.test/api/v1/tasks",
    );
  });

  test("sends a JSON body with a fresh Idempotency-Key on every POST", async () => {
    const server = fakeServer(json(user), json(user));
    const client = createClient({ fetch: server.fetch });
    const body = { email: "ada@example.test", password: "a long password" };

    const signedIn = await client.request(loginRoute, { body });
    await client.request(loginRoute, { body });

    expectTypeOf(signedIn).toEqualTypeOf<User>();
    const [first, second] = server.sent;
    expect(first).toMatchObject({ method: "POST", body });
    expect(first?.headers.get("content-type")).toBe("application/json");
    expect(first?.headers.get("idempotency-key")).toMatch(uuid);
    expect(second?.headers.get("idempotency-key")).toMatch(uuid);
    expect(second?.headers.get("idempotency-key")).not.toBe(
      first?.headers.get("idempotency-key"),
    );
  });

  test("sends an Idempotency-Key on writes whose route takes one, and lets the caller choose it", async () => {
    const server = fakeServer(
      json({ task: task(7), change: null }),
      new Response(null, { status: 204 }),
    );
    const client = createClient({ fetch: server.fetch });

    await client.request(updateTaskRoute, {
      params: { ref: "ENG-7" },
      headers: { "if-match": '"1"', "idempotency-key": "retry-of-one-edit" },
      body: { title: "Renamed" },
    });
    await client.request(deleteDependencyRoute, {
      params: { ref: "ENG-7", blockerRef: "ENG-3" },
    });

    const [update, removal] = server.sent;
    expect(update?.method).toBe("PATCH");
    expect(update?.headers.get("if-match")).toBe('"1"');
    expect(update?.headers.get("idempotency-key")).toBe("retry-of-one-edit");
    expect(removal?.method).toBe("DELETE");
    expect(removal?.url).toBe("/api/v1/tasks/ENG-7/dependencies/ENG-3");
    expect(removal?.headers.get("idempotency-key")).toMatch(uuid);
  });

  test("never makes up an Idempotency-Key that the route requires", async () => {
    const server = fakeServer(json({}));
    const withoutKey = { "if-match": '"a.b"' } as {
      "if-match": string;
      "idempotency-key": string;
    };
    const { id } = task(7);
    await createClient({ fetch: server.fetch })
      .request(createInitiativeRoute, {
        params: { id },
        headers: withoutKey,
        body: {
          name: "Pilot",
          goal: "Open",
          ownerId: id,
          targetOn: "2027-03-31",
          taskIds: [id],
        },
      })
      .catch(() => {});
    expect(server.sent[0]?.method).toBe("POST");
    expect(server.sent[0]?.headers.has("idempotency-key")).toBe(false);
  });

  test("moves a task without a retry key or version", async () => {
    const server = fakeServer(json({ changed: true }));
    const client = createClient({ fetch: server.fetch });
    const body = { taskId: task(7).id, before: null };
    const result = await client.request(reorderTaskRoute, {
      params: { key: "ENG" },
      body,
    });
    expectTypeOf(result).toEqualTypeOf<{ changed: boolean }>();
    expect(result).toEqual({ changed: true });
    const [sent] = server.sent;
    expect(sent).toMatchObject({
      method: "PATCH",
      url: "/api/v1/teams/ENG/task-order",
      body,
    });
    expect(sent?.headers.has("if-match")).toBe(false);
    expect(sent?.headers.has("idempotency-key")).toBe(false);
  });

  test("answers undefined for a response without content", async () => {
    const server = fakeServer(new Response(null, { status: 204 }));
    const ended = await createClient({ fetch: server.fetch }).request(
      logoutRoute,
    );
    expect(ended).toBeUndefined();
    expectTypeOf(ended).toEqualTypeOf<undefined>();
  });

  test("a personal token is sent unchanged", async () => {
    const server = fakeServer(json(me));
    await createClient({ token: "rsp_secret", fetch: server.fetch }).request(
      meRoute,
    );
    expect(
      server.sent.map((each) => [each.url, each.headers.get("authorization")]),
    ).toEqual([["/api/v1/me", "Bearer rsp_secret"]]);
  });

  test("the answer of /me from a server that names no session is accepted, with no session", async () => {
    const { session, ...answerWithoutSession } = me;
    const server = fakeServer(json(answerWithoutSession));
    const caller = await createClient({ fetch: server.fetch }).request(meRoute);
    expect(caller.session).toBeNull();
  });

  test("client-wide headers go on every request, under the client's own headers and the call's headers", async () => {
    const server = fakeServer(json(me), json({ task: task(7), change: null }));
    const client = createClient({
      token: "rsp_secret",
      fetch: server.fetch,
      headers: {
        ...proxyHeaders,
        authorization: "Bearer from-extra-headers",
        "content-type": "text/plain",
        "idempotency-key": "from-extra-headers",
        "if-match": '"0"',
      },
    });

    await client.request(meRoute);
    await client.request(updateTaskRoute, {
      params: { ref: "ENG-7" },
      headers: { "if-match": '"1"' },
      body: { title: "Renamed" },
    });

    const [read, update] = server.sent;
    for (const sent of [read, update]) {
      expect(Object.fromEntries(sent?.headers ?? [])).toMatchObject(
        proxyHeaders,
      );
      expect(sent?.headers.get("authorization")).toBe("Bearer rsp_secret");
    }
    expect(update?.headers.get("content-type")).toBe("application/json");
    expect(update?.headers.get("idempotency-key")).toMatch(uuid);
    expect(update?.headers.get("if-match")).toBe('"1"');
  });

  test("rejects a body that does not match the route's schema", async () => {
    const server = fakeServer(json({ ...me, email: "not an email" }));
    await expect(
      createClient({ fetch: server.fetch }).request(meRoute),
    ).rejects.toThrow();
  });

  test("types the options from the route", () => {
    const client = createClient({ fetch: fakeServer().fetch });
    const callsThatDoNotCompile = () => [
      // @ts-expect-error creating a task needs a body
      client.request(createTaskRoute),
      client.request(createTaskRoute, {
        // @ts-expect-error a title is a string
        body: { projectId: ids.project, title: 7 },
      }),
      // @ts-expect-error reading the caller takes no body
      client.request(meRoute, { body: {} }),
      // @ts-expect-error reading a task needs its reference
      client.request(getTaskRoute, { query: {} }),
    ];
    expectTypeOf(callsThatDoNotCompile).toBeFunction();
  });
});

describe("problems", () => {
  test("a problem document becomes a ProblemError with its slug and extra fields", async () => {
    const server = fakeServer(
      problem({
        type: "urn:resolay:problem:handoff-without-change",
        title:
          "A handoff note needs a write that changes the assignee or delegate",
        status: 422,
        assigneeId: null,
        delegateId: ids.actor,
      }),
    );
    const error = await createClient({ fetch: server.fetch })
      .request(updateTaskRoute, {
        params: { ref: "ENG-7" },
        body: { handoffNote: "Over to you" },
      })
      .catch((caught: unknown) => caught);

    expect(isProblem(error, "handoff-without-change")).toBe(true);
    expect(isProblem(error, "not-found")).toBe(false);
    expect(error).toMatchObject({
      status: 422,
      slug: "handoff-without-change",
      message:
        "A handoff note needs a write that changes the assignee or delegate",
      problem: { delegateId: ids.actor },
    });
  });

  test("the detail becomes the message when the problem has one", async () => {
    const server = fakeServer(
      problem({
        type: "urn:resolay:problem:sso-denied",
        title: "Single sign-on refused",
        status: 403,
        detail: "Ask an admin for an invite.",
      }),
    );
    const error = await createClient({ fetch: server.fetch })
      .request(meRoute)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProblemError);
    expect((error as ProblemError).message).toBe("Ask an admin for an invite.");
  });

  test("a failure without a problem document still becomes a ProblemError, without a slug", async () => {
    const server = fakeServer(
      new Response("<html>Bad gateway</html>", {
        status: 502,
        statusText: "Bad Gateway",
        headers: { "content-type": "text/html" },
      }),
    );
    const error = await createClient({ fetch: server.fetch })
      .request(meRoute)
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      status: 502,
      slug: null,
      problem: { type: "about:blank", title: "Bad Gateway", status: 502 },
    });
  });
});

test("requestAll follows nextCursor and collects every item", async () => {
  const project = (key: string) => ({
    id: ids.project,
    key,
    name: key,
    agentGuidance: null,
    createdAt: at,
    visibility: "private",
    myRole: "admin",
  });
  const server = fakeServer(
    json({ data: [project("ENG"), project("OPS")], nextCursor: "c1" }),
    json({ data: [project("WEB")], nextCursor: null }),
  );
  const projects = await createClient({ fetch: server.fetch }).requestAll(
    listProjectsRoute,
    { query: { limit: 2 } },
  );
  expect(projects.map((each) => each.key)).toEqual(["ENG", "OPS", "WEB"]);
  expect(server.sent.map((each) => each.url)).toEqual([
    "/api/v1/projects?limit=2",
    "/api/v1/projects?limit=2&cursor=c1",
  ]);
});

describe("client credentials", () => {
  const baseUrl = "https://resolay.example.test";
  const credentials = {
    clientId: "4f1c9a2be07d4c85a3e6b9d20f7c1a58",
    clientSecret: "rss_8hT3kQ9mV2xC7bN4pL6wR1zY5dF0gJ",
  };
  const hourInSeconds = 3600;

  function issued(number: number, expiresIn = hourInSeconds) {
    return json({
      access_token: `rso_${number}`,
      token_type: "Bearer",
      expires_in: expiresIn,
      scope: "read tasks:write comments:write",
    });
  }

  const unauthenticated = () =>
    problem({
      type: "urn:resolay:problem:unauthenticated",
      title: "Authentication required",
      status: 401,
    });

  type Exchange = { url: string; headers: Headers; body: string | undefined };

  function agentServer(
    answers: { tokens: (Response | Promise<Response>)[]; api?: Response[] },
    options: { clientSecret?: string; scopes?: Scope[] } & Pick<
      ClientOptions,
      "headers"
    > = {},
  ) {
    const tokenRequests: Exchange[] = [];
    const apiRequests: Exchange[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const exchange = {
        url: String(input),
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? init.body : undefined,
      };
      const isToken = exchange.url === `${baseUrl}/oauth/token`;
      (isToken ? tokenRequests : apiRequests).push(exchange);
      const answer = (isToken ? answers.tokens : (answers.api ?? [])).shift();
      if (!answer) throw new Error(`no answer left for ${exchange.url}`);
      return answer;
    };
    const client = createClient({ baseUrl, ...credentials, ...options, fetch });
    const bearers = () =>
      apiRequests.map((each) => each.headers.get("authorization"));
    return { client, tokenRequests, apiRequests, bearers };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  test("it posts its client ID and secret over HTTP Basic and asks for read, tasks:write, and comments:write", async () => {
    const server = agentServer({ tokens: [issued(1)], api: [json(me)] });
    await server.client.request(meRoute);
    const [request] = server.tokenRequests;
    expect(request?.headers.get("authorization")).toBe(
      `Basic ${btoa(`${credentials.clientId}:${credentials.clientSecret}`)}`,
    );
    expect(request?.headers.get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(Object.fromEntries(new URLSearchParams(request?.body))).toEqual({
      grant_type: "client_credentials",
      scope: "read tasks:write comments:write",
    });
  });

  test("client-wide headers go on the token request and the API request, under the token request's own headers", async () => {
    const server = agentServer(
      { tokens: [issued(1)], api: [json(me)] },
      {
        headers: {
          ...proxyHeaders,
          authorization: "Bearer from-extra-headers",
          "content-type": "text/plain",
        },
      },
    );
    await server.client.request(meRoute);
    const [tokenRequest] = server.tokenRequests;
    const [apiRequest] = server.apiRequests;
    for (const request of [tokenRequest, apiRequest]) {
      expect(Object.fromEntries(request?.headers ?? [])).toMatchObject(
        proxyHeaders,
      );
    }
    expect(tokenRequest?.headers.get("authorization")).toMatch(/^Basic /);
    expect(tokenRequest?.headers.get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(server.bearers()).toEqual(["Bearer rso_1"]);
  });

  test("it form-urlencodes the client ID and secret inside HTTP Basic", async () => {
    const server = agentServer(
      { tokens: [issued(1)], api: [json(me)] },
      { clientSecret: "rss_a+b c:d%" },
    );
    await server.client.request(meRoute);
    expect(server.tokenRequests[0]?.headers.get("authorization")).toBe(
      `Basic ${btoa(`${credentials.clientId}:rss_a%2Bb%20c%3Ad%25`)}`,
    );
  });

  test("it asks for the scopes it was given", async () => {
    const server = agentServer(
      { tokens: [issued(1)], api: [json(me)] },
      { scopes: ["read", "comments:write"] },
    );
    await server.client.request(meRoute);
    const [request] = server.tokenRequests;
    expect(new URLSearchParams(request?.body).get("scope")).toBe(
      "read comments:write",
    );
  });

  test("the client reuses a token", async () => {
    const server = agentServer({
      tokens: [issued(1)],
      api: [json(me), json(me)],
    });
    await server.client.request(meRoute);
    await server.client.request(meRoute);
    expect(server.tokenRequests).toHaveLength(1);
    expect(server.bearers()).toEqual(["Bearer rso_1", "Bearer rso_1"]);
  });

  test("it fetches a new token shortly before expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const issuedAt = Date.parse(at);
    vi.setSystemTime(issuedAt);
    const server = agentServer({
      tokens: [issued(1), issued(2)],
      api: [json(me), json(me), json(me)],
    });
    await server.client.request(meRoute);
    vi.setSystemTime(issuedAt + (hourInSeconds - 60) * 1000);
    await server.client.request(meRoute);
    vi.setSystemTime(issuedAt + (hourInSeconds - 59) * 1000);
    await server.client.request(meRoute);
    expect(server.bearers()).toEqual([
      "Bearer rso_1",
      "Bearer rso_1",
      "Bearer rso_2",
    ]);
  });

  test("a 401 makes it fetch once and retry once", async () => {
    const server = agentServer({
      tokens: [issued(1), issued(2)],
      api: [unauthenticated(), json({ task: task(7), change: null }, 201)],
    });
    const created = await server.client.request(createTaskRoute, {
      body: { projectId: ids.project, title: "Task 7" },
    });
    expect(created.task.identifier).toBe("ENG-7");
    expect(server.tokenRequests).toHaveLength(2);
    expect(server.bearers()).toEqual(["Bearer rso_1", "Bearer rso_2"]);
    const [first, retry] = server.apiRequests;
    expect(retry?.body).toBe(first?.body);
    expect(retry?.headers.get("idempotency-key")).toBe(
      first?.headers.get("idempotency-key"),
    );
  });

  test("a second 401 is not retried again", async () => {
    const server = agentServer({
      tokens: [issued(1), issued(2)],
      api: [unauthenticated(), unauthenticated()],
    });
    const error = await server.client
      .request(meRoute)
      .catch((caught: unknown) => caught);
    expect(isProblem(error, "unauthenticated")).toBe(true);
    expect(server.bearers()).toEqual(["Bearer rso_1", "Bearer rso_2"]);
    expect(server.tokenRequests).toHaveLength(2);
  });

  test("concurrent requests share one token fetch", async () => {
    const token = Promise.withResolvers<Response>();
    const server = agentServer({
      tokens: [token.promise],
      api: [json(me), json(me), json(me)],
    });
    const requests = [1, 2, 3].map(() => server.client.request(meRoute));
    token.resolve(issued(1));
    await Promise.all(requests);
    expect(server.tokenRequests).toHaveLength(1);
    expect(server.bearers()).toEqual([
      "Bearer rso_1",
      "Bearer rso_1",
      "Bearer rso_1",
    ]);
  });

  test("a token error surfaces invalid_client", async () => {
    const server = agentServer({
      tokens: [
        json(
          {
            error: "invalid_client",
            error_description: "Too many failed attempts",
          },
          429,
        ),
      ],
    });
    const error = await server.client
      .request(meRoute)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OAuthTokenError);
    expect(error).toMatchObject({
      status: 429,
      error: "invalid_client",
      errorDescription: "Too many failed attempts",
    });
    expect(server.apiRequests).toEqual([]);
  });

  test("a failed token fetch is tried again on the next request", async () => {
    const server = agentServer({
      tokens: [json({ error: "invalid_client" }, 401), issued(1)],
      api: [json(me)],
    });
    await expect(server.client.request(meRoute)).rejects.toThrow(
      OAuthTokenError,
    );
    await server.client.request(meRoute);
    expect(server.bearers()).toEqual(["Bearer rso_1"]);
  });

  test("takes a personal token or a client ID with its secret, never both or half a pair", () => {
    expectTypeOf<{ token: string }>().toExtend<ClientOptions>();
    expectTypeOf<typeof credentials>().toExtend<ClientOptions>();
    expectTypeOf<
      { token: string } & typeof credentials
    >().not.toExtend<ClientOptions>();
    expectTypeOf<{ clientId: string }>().not.toExtend<ClientOptions>();
    expectTypeOf<{ clientSecret: string }>().not.toExtend<ClientOptions>();
    expectTypeOf<{
      token: string;
      scopes: ["read"];
    }>().not.toExtend<ClientOptions>();
  });

  test("concurrent requests that all get a 401 share one new token and each retry once", async () => {
    const replacement = Promise.withResolvers<Response>();
    const server = agentServer({
      tokens: [issued(1), replacement.promise],
      api: [
        json(me),
        unauthenticated(),
        unauthenticated(),
        unauthenticated(),
        json(me),
        json(me),
        json(me),
      ],
    });
    await server.client.request(meRoute);
    const requests = [1, 2, 3].map(() => server.client.request(meRoute));
    await vi.waitFor(() => expect(server.tokenRequests).toHaveLength(2));
    replacement.resolve(issued(2));
    await Promise.all(requests);
    expect(server.tokenRequests).toHaveLength(2);
    expect(server.bearers()).toEqual([
      "Bearer rso_1",
      "Bearer rso_1",
      "Bearer rso_1",
      "Bearer rso_1",
      "Bearer rso_2",
      "Bearer rso_2",
      "Bearer rso_2",
    ]);
  });
});

describe("agents", () => {
  test("me answers an agent token with the agent, its owner, its scopes, and its projects", async () => {
    const server = fakeServer(
      json({
        id: ids.agent,
        kind: "agent",
        handle: "coder",
        displayName: "Coder",
        description: "",
        ownerId: ids.actor,
        clientId: "4f1c9a2be07d4c85a3e6b9d20f7c1a58",
        clientSecretCreatedAt: at,
        createdAt: at,
        deactivatedAt: null,
        scopes: ["read", "comments:write"],
        projects: [
          { id: ids.project, key: "ENG", name: "Eng", role: "member" },
        ],
        session: null,
      }),
    );
    const caller = await createClient({
      token: "the-agent-token",
      fetch: server.fetch,
    }).request(meRoute);
    expect(
      caller.kind === "agent"
        ? [caller.ownerId, caller.scopes, caller.projects.map((p) => p.key)]
        : null,
    ).toEqual([ids.actor, ["read", "comments:write"], ["ENG"]]);
  });

  test("rotating an agent's secret posts to the agent's rotate-secret and the new secret comes back", async () => {
    const clientId = "4f1c9a2be07d4c85a3e6b9d20f7c1a58";
    const server = fakeServer(
      json({
        clientId,
        clientSecret: "the-client-secret",
        clientSecretCreatedAt: at,
      }),
    );
    const rotated = await createClient({ fetch: server.fetch }).request(
      rotateAgentSecretRoute,
      { params: { id: ids.agent } },
    );
    expect(rotated).toEqual({
      clientId,
      clientSecret: "the-client-secret",
      clientSecretCreatedAt: at,
    });
    expect(server.sent).toMatchObject([
      {
        method: "POST",
        url: `/api/v1/agents/${ids.agent}/rotate-secret`,
      },
    ]);
  });
});

describe("moves, key changes, and hidden tasks", () => {
  test("a move is a task update with projectId, and a key change is a project update with key", async () => {
    const server = fakeServer(
      json({ task: { ...task(3), identifier: "OPS-3" }, change: null }),
      json({
        id: ids.project,
        key: "CORE",
        name: "Core",
        agentGuidance: null,
        createdAt: at,
        visibility: "private",
        myRole: "admin",
      }),
    );
    const client = createClient({ fetch: server.fetch });
    const moved = await client.request(updateTaskRoute, {
      params: { ref: "ENG-3" },
      body: { projectId: ids.project },
    });
    const project = await client.request(updateProjectRoute, {
      params: { key: "ENG" },
      body: { key: "CORE", name: "Core" },
    });
    expect([moved.task.identifier, project.key]).toEqual(["OPS-3", "CORE"]);
    expect(
      server.sent.map((each) => [each.method, each.url, each.body]),
    ).toEqual([
      ["PATCH", "/api/v1/tasks/ENG-3", { projectId: ids.project }],
      ["PATCH", "/api/v1/projects/ENG", { key: "CORE", name: "Core" }],
    ]);
  });

  test("isHiddenTask tells a hidden placeholder from a task the caller can read", async () => {
    const readable = {
      id: ids.task,
      identifier: "ENG-1",
      projectId: ids.project,
      title: "Seen",
      statusType: "started",
      assigneeId: null,
      delegateId: null,
      holderId: null,
      isBlocked: false,
      parentId: null,
    };
    const hidden = { id: "0190f6a0-0000-7000-8000-000000000009", hidden: true };
    const server = fakeServer(
      json({ nodes: [readable, hidden], edges: [], truncated: false }),
    );
    const graph = await createClient({ fetch: server.fetch }).request(
      getTaskGraphRoute,
      { params: { ref: "ENG-1" } },
    );
    expect(
      graph.nodes.map((node) =>
        isHiddenTask(node) ? `hidden ${node.id}` : node.title,
      ),
    ).toEqual(["Seen", `hidden ${hidden.id}`]);
  });
});

describe("notifications", () => {
  const notification = {
    id: ids.notification,
    type: "taskAssignedToYou",
    category: "assignments",
    createdAt: at,
    readAt: null,
    snoozedUntilAt: null,
    archivedAt: null,
    emailedAt: null,
    actor: {
      id: ids.agent,
      kind: "agent",
      handle: "coder",
      displayName: "Coder",
    },
    task: {
      id: ids.task,
      identifier: "ENG-7",
      projectId: ids.project,
      outcomeId: null,
      title: "Task 7",
      statusType: "started",
      assigneeId: ids.actor,
      delegateId: null,
      holderId: ids.actor,
      isBlocked: false,
      parentId: null,
    },
    comment: null,
  };
  const channels = { desktop: true, mobile: true, email: false };
  const settings = {
    notificationCategoryPreferences: {
      assignments: channels,
      mentions: channels,
      commentsAndReplies: channels,
      statusChanges: channels,
      pullRequests: channels,
    },
    notificationChannelPreferences: channels,
  };
  const noContent = () => new Response(null, { status: 204 });

  test("a request leaves a caller's position alone when options are reused or frozen", async () => {
    const unknown = { ...notification, type: "later" };
    const page = () =>
      json({ data: [notification, unknown], nextCursor: null });
    const client = createClient(fakeServer(page(), page(), page()));
    const options = { offset: 5, onUnreadable: vi.fn() };
    await client.request(listNotificationsRoute, options);
    expect(options.offset).toBe(5);
    await client.request(listNotificationsRoute, Object.freeze(options));
    await client.requestAll(listNotificationsRoute, options);
    expect(options.onUnreadable.mock.calls).toEqual([
      [1, unknown],
      [1, unknown],
      [1, unknown],
    ]);
  });

  test("unknown notification values keep their places across pages, including an unreadable page", async () => {
    const later = { ...notification, type: "later" };
    const last = {
      ...notification,
      id: "0190f6a0-0000-7000-8000-00000000000b",
      task: { ...notification.task, identifier: "ENG-8", title: "Task 8" },
    };
    const mixed = () =>
      createClient(
        fakeServer(json({ data: [notification, later], nextCursor: null })),
      );
    await expect(mixed().request(listNotificationsRoute)).rejects.toThrow();
    await expect(mixed().requestAll(listNotificationsRoute)).rejects.toThrow();
    const server = fakeServer(
      json({ data: [notification, later], nextCursor: "a" }),
      json({ data: [{ ...later, category: "later" }], nextCursor: "b" }),
      json({ data: [{ ...last, extra: true }], nextCursor: null }),
    );
    const skipped = vi.fn();
    const client = createClient({ fetch: server.fetch });
    expect(
      await client.requestAll(listNotificationsRoute, {
        onUnreadable: skipped,
      }),
    ).toEqual([notification, last]);
    expect(skipped.mock.calls).toEqual([
      [1, later],
      [2, { ...later, category: "later" }],
    ]);
    expect(server.sent[1]?.url).toContain("cursor=a");
    expect(server.sent.at(-1)?.url).toContain("cursor=b");
    for (const value of [
      { ...later, readAt: 1 },
      { ...notification, type: 1 },
    ]) {
      const invalid = fakeServer(json({ data: [value], nextCursor: null }));
      await expect(
        createClient(invalid).request(listNotificationsRoute, {
          onUnreadable: skipped,
        }),
      ).rejects.toThrow();
    }
    await expect(
      createClient(fakeServer(json(later))).request(updateNotificationRoute, {
        params: { id: ids.notification },
        body: { read: true },
      }),
    ).rejects.toThrow();
  });

  test("the inbox list sends unreadOnly, includeSnoozed, limit, and cursor, and parses each notification", async () => {
    const server = fakeServer(json({ data: [notification], nextCursor: "c2" }));
    const inbox = await createClient({ fetch: server.fetch }).request(
      listNotificationsRoute,
      {
        query: {
          unreadOnly: "true",
          includeSnoozed: "true",
          limit: 20,
          cursor: "c1",
        },
      },
    );
    expect(server.sent).toMatchObject([
      {
        method: "GET",
        url: "/api/v1/notifications?unreadOnly=true&includeSnoozed=true&limit=20&cursor=c1",
      },
    ]);
    expect(inbox).toEqual({ data: [notification], nextCursor: "c2" });
    expectTypeOf(inbox.data).toEqualTypeOf<Notification[]>();
  });

  test("an update sends a snoozedUntilAt with a UTC offset as given, and the answer comes back in UTC ending in Z", async () => {
    const snoozed = { ...notification, snoozedUntilAt: at };
    const server = fakeServer(json(snoozed));
    const client = createClient({ fetch: server.fetch });
    const inTokyo = "2026-12-06T19:00:00.000+09:00";

    expect(
      await client.request(updateNotificationRoute, {
        params: { id: ids.notification },
        body: { snoozedUntilAt: inTokyo },
      }),
    ).toEqual(snoozed);
    expect(server.sent).toMatchObject([
      {
        method: "PATCH",
        url: `/api/v1/notifications/${ids.notification}`,
        body: { snoozedUntilAt: inTokyo },
      },
    ]);
  });

  test("an update patches read and snoozedUntilAt, a null snoozedUntilAt is sent as null, and the group comes back", async () => {
    const snoozed = { ...notification, snoozedUntilAt: at };
    const server = fakeServer(json(snoozed), json(notification));
    const client = createClient({ fetch: server.fetch });
    const params = { id: ids.notification };

    expect(
      await client.request(updateNotificationRoute, {
        params,
        body: { read: true, snoozedUntilAt: at },
      }),
    ).toEqual(snoozed);
    await client.request(updateNotificationRoute, {
      params,
      body: { snoozedUntilAt: null },
    });

    expect(server.sent).toMatchObject([
      {
        method: "PATCH",
        url: `/api/v1/notifications/${ids.notification}`,
        body: { read: true, snoozedUntilAt: at },
      },
      {
        method: "PATCH",
        url: `/api/v1/notifications/${ids.notification}`,
        body: { snoozedUntilAt: null },
      },
    ]);
  });

  test("archive, read-all, and archive-read post with an Idempotency-Key and archive-read names the archive", async () => {
    const server = fakeServer(
      noContent(),
      noContent(),
      noContent(),
      json(ids.notification),
    );
    const client = createClient({ fetch: server.fetch });
    const upTo = { body: { upToId: ids.notification } };

    expect(
      await client.request(archiveNotificationRoute, {
        params: { id: ids.notification },
      }),
    ).toBeUndefined();
    expect(
      await client.request(readAllNotificationsRoute, upTo),
    ).toBeUndefined();
    expect(
      await client.request(archiveReadNotificationsRoute, upTo),
    ).toBeUndefined();
    expect(
      await client.request(archiveReadNotificationsRoute, {
        ...upTo,
        query: { returnId: "true" },
      }),
    ).toBe(ids.notification);

    expect(server.sent).toMatchObject([
      {
        method: "POST",
        url: `/api/v1/notifications/${ids.notification}/archive`,
        body: undefined,
      },
      {
        method: "POST",
        url: "/api/v1/notifications/read-all",
        body: { upToId: ids.notification },
      },
      {
        method: "POST",
        url: "/api/v1/notifications/archive-read",
        body: { upToId: ids.notification },
      },
      {
        method: "POST",
        url: "/api/v1/notifications/archive-read?returnId=true",
        body: { upToId: ids.notification },
      },
    ]);
    for (const sent of server.sent) {
      expect(sent.headers.get("idempotency-key")).toMatch(uuid);
    }
  });

  test("a task's subscribers are listed, and a person is subscribed with PUT and unsubscribed with DELETE, me included", async () => {
    const subscriber = {
      id: ids.actor,
      kind: "human",
      handle: "ada",
      displayName: "Ada",
      ownerId: null,
      deactivatedAt: null,
    };
    const server = fakeServer(
      json({ data: [subscriber], nextCursor: null }),
      noContent(),
      noContent(),
    );
    const client = createClient({ fetch: server.fetch });

    const { data } = await client.request(listTaskSubscribersRoute, {
      params: { ref: "ENG-7" },
      query: { limit: 10 },
    });
    expect(data).toEqual([subscriber]);
    expect(
      await client.request(subscribeToTaskRoute, {
        params: { ref: "ENG-7", userId: "me" },
      }),
    ).toBeUndefined();
    expect(
      await client.request(unsubscribeFromTaskRoute, {
        params: { ref: "ENG-7", userId: ids.actor },
      }),
    ).toBeUndefined();

    expect(server.sent).toMatchObject([
      { method: "GET", url: "/api/v1/tasks/ENG-7/subscribers?limit=10" },
      { method: "PUT", url: "/api/v1/tasks/ENG-7/subscribers/me" },
      {
        method: "DELETE",
        url: `/api/v1/tasks/ENG-7/subscribers/${ids.actor}`,
      },
    ]);
  });

  test("tasks filter by subscriber=me", async () => {
    const server = fakeServer(json({ data: [task(7)], nextCursor: null }));
    const { data } = await createClient({ fetch: server.fetch }).request(
      listTasksRoute,
      { query: { subscriber: "me" } },
    );
    expect(data.map((each) => each.identifier)).toEqual(["ENG-7"]);
    expect(server.sent[0]?.url).toBe("/api/v1/tasks?subscriber=me");
  });

  test("only the requested view can report unreadable tasks", async () => {
    const mismatch = { ...task(7), pullRequestState: "later" };
    const page = (id: string) =>
      json({
        view: { id, version: 3 },
        data: [mismatch],
        nextCursor: null,
      });
    const client = createClient(fakeServer(page(ids.agent), page(ids.view)));
    const onUnreadable = vi.fn();
    const options = { query: { view: ids.view }, onUnreadable };
    await expect(client.request(listTasksRoute, options)).rejects.toThrow(
      "the answer names view",
    );
    expect(onUnreadable).not.toHaveBeenCalled();
    await expect(
      client.request(listTasksRoute, options),
    ).resolves.toMatchObject({
      data: [],
      view: { id: ids.view },
    });
    expect(onUnreadable.mock.calls).toEqual([[0, mismatch]]);
  });

  test("tasks of a view come only from pages that name the view", async () => {
    const page = (view?: string, nextCursor: string | null = null) =>
      json({
        data: [task(7)],
        nextCursor,
        ...(view && { view: { id: view, version: 3 } }),
      });
    const asked = { query: { view: ids.view.toUpperCase() } };
    const client = (...pages: Response[]) =>
      createClient({ fetch: fakeServer(...pages).fetch });
    expect(
      await client(page(ids.view)).request(listTasksRoute, asked),
    ).toMatchObject({ view: { id: ids.view, version: 3 } });
    await expect(client(page()).request(listTasksRoute, asked)).rejects.toThrow(
      "the answer names no view",
    );
    await expect(
      client(page(ids.agent)).request(listTasksRoute, asked),
    ).rejects.toThrow(`the answer names view ${ids.agent}`);
    await expect(
      client(page(ids.view, "next"), page()).requestAll(listTasksRoute, asked),
    ).rejects.toThrow("the answer names no view");
    for (const status of [200, 204])
      await expect(
        client(new Response(null, { status })).request(listTasksRoute, asked),
      ).rejects.toThrow("the answer names no view");
    const agentPage = (view?: string) =>
      json({
        data: [],
        nextAgent: null,
        ...(view && { view: { id: view, version: 3 } }),
      });
    await expect(
      client(agentPage()).request(listAgentTasksRoute, asked),
    ).rejects.toThrow("the answer names no view");
    await expect(
      client(agentPage(ids.agent)).request(listAgentTasksRoute, asked),
    ).rejects.toThrow(`the answer names view ${ids.agent}`);
  });

  test("the view of an answer is compared with the view that was sent, and only for tasks", async () => {
    const answer = { data: [], nextCursor: null };
    const query = { view: ids.view };
    const changing = createClient({
      fetch: async () => {
        query.view = ids.agent;
        return json({ ...answer, view: { id: ids.agent, version: 1 } });
      },
    });
    await expect(changing.request(listTasksRoute, { query })).rejects.toThrow(
      `Asked for the tasks of view ${ids.view}, and the answer names view ${ids.agent}`,
    );
    const server = fakeServer(json(answer));
    const shared = { query: { limit: 1, view: ids.view } };
    expect(await createClient(server).request(listTeamsRoute, shared)).toEqual(
      answer,
    );
  });

  test("notification settings are read with GET and merged with PATCH, which answers the merged settings", async () => {
    const merged = {
      ...settings,
      notificationChannelPreferences: { ...channels, mobile: false },
    };
    const server = fakeServer(json(settings), json(merged));
    const client = createClient({ fetch: server.fetch });

    expect(await client.request(getNotificationSettingsRoute)).toEqual(
      settings,
    );
    const updated = await client.request(updateNotificationSettingsRoute, {
      body: { notificationChannelPreferences: { mobile: false } },
    });
    expect(updated).toEqual(merged);
    expectTypeOf(updated).toEqualTypeOf<NotificationSettings>();

    expect(server.sent).toMatchObject([
      { method: "GET", url: "/api/v1/me/notification-settings" },
      {
        method: "PATCH",
        url: "/api/v1/me/notification-settings",
        body: { notificationChannelPreferences: { mobile: false } },
      },
    ]);
  });
});

test("task activity keeps the progress update and sequence beside unknown entries", async () => {
  const progress = {
    kind: "comment",
    comment: {
      id: ids.notification,
      taskId: ids.task,
      authorId: ids.agent,
      parentId: null,
      body: "Checking the pier.",
      createdAt: at,
      editedAt: null,
      deletedAt: null,
      type: "agent_progress",
      changeId: null,
      resolvedById: null,
      resolvedAt: null,
    },
  };
  const server = fakeServer(
    json({
      data: [
        { kind: "later" },
        progress,
        { kind: "comment", comment: { type: "later" } },
      ],
      lastSeq: 28,
    }),
  );
  const skipped: number[] = [];
  const page = await createClient(server).request(getTaskTimelineRoute, {
    params: { ref: "ENG-7" },
    onUnreadable: (index) => skipped.push(index),
  });
  expect(page).toEqual({ data: [progress], lastSeq: 28 });
  expect(skipped).toEqual([0, 2]);
});

test("a newer grouping leaves the shared default available", async () => {
  const common = {
    projectId: null,
    viewType: "myTasks",
    createdAt: at,
    updatedAt: at,
  };
  const shared = {
    ...common,
    id: ids.view,
    type: "workspace",
    preferences: { taskGrouping: "priority" },
  };
  const mine = {
    ...common,
    id: ids.viewPreferences,
    type: "user",
    preferences: { taskGrouping: "holder", fieldLabels: true },
  };
  const server = fakeServer(
    json({ data: [mine, { ...shared, teamId: null }] }),
  );
  const route = listViewPreferencesRoute;
  const page = route.responses[200].content["application/json"].schema;
  const record = page.shape.data.element;
  const values = record.shape.preferences;
  const taskGrouping = values.shape.taskGrouping
    .unwrap()
    .extract(["status", "statusType", "priority", "activityDate", "none"]);
  const released = page.extend({
    data: record
      .extend({
        preferences: values.extend({ taskGrouping: taskGrouping.optional() }),
      })
      .array(),
  });
  const earlier = {
    ...route,
    responses: {
      ...route.responses,
      200: {
        ...route.responses[200],
        content: { "application/json": { schema: released } },
      },
    },
  };
  const skipped = vi.fn();
  expect(page.parse({ data: [mine] }).data).toEqual([mine]);
  await expect(
    createClient(server).request(earlier as typeof route, {
      onUnreadable: skipped,
      query: { viewType: "myTasks" },
    }),
  ).resolves.toEqual({ data: [shared] });
  expect(skipped.mock.calls).toEqual([[0, mine]]);
});

describe("view preferences", () => {
  test("view preferences are created with POST, listed by view type and project, replaced with PATCH, and deleted with DELETE", async () => {
    const preferences = { layout: "board", taskGrouping: "priority" } as const;
    const record = {
      id: ids.viewPreferences,
      type: "user",
      viewType: "allTasks",
      projectId: ids.project,
      preferences,
      createdAt: at,
      updatedAt: at,
    };
    const emptied = { ...record, preferences: {} };
    const server = fakeServer(
      json(record, 201),
      json({ data: [record] }),
      json(emptied),
      new Response(null, { status: 204 }),
    );
    const client = createClient({ fetch: server.fetch });
    const params = { id: ids.viewPreferences };
    const created = {
      type: "user",
      viewType: "allTasks",
      project: "ENG",
    } as const;

    const saved = await client.request(createViewPreferencesRoute, {
      body: { ...created, preferences },
    });
    expect(saved).toEqual(record);
    expectTypeOf(saved).toEqualTypeOf<ViewPreferences>();
    const { data } = await client.request(listViewPreferencesRoute, {
      query: { viewType: "allTasks", project: "ENG" },
    });
    expect(data).toEqual([record]);
    expectTypeOf(data).toEqualTypeOf<ViewPreferences[]>();
    const updated = await client.request(updateViewPreferencesRoute, {
      params,
      body: { preferences: {} },
    });
    expect(updated).toEqual(emptied);
    expectTypeOf(updated).toEqualTypeOf<ViewPreferences>();
    expect(
      await client.request(deleteViewPreferencesRoute, { params }),
    ).toBeUndefined();

    expect(server.sent).toMatchObject([
      {
        method: "POST",
        url: "/api/v1/view-preferences",
        body: { ...created, preferences },
      },
      {
        method: "GET",
        url: "/api/v1/view-preferences?viewType=allTasks&project=ENG",
      },
      {
        method: "PATCH",
        url: `/api/v1/view-preferences/${ids.viewPreferences}`,
        body: { preferences: {} },
      },
      {
        method: "DELETE",
        url: `/api/v1/view-preferences/${ids.viewPreferences}`,
        body: undefined,
      },
    ]);
  });
});
