import { describe, expect, test, vi } from "vitest";
import {
  answerNetworkFirst,
  changesSession,
  forgetSavedAnswers,
  isServerError,
  type OfflineRequest,
  offlineRuleFor,
  offlineTaskLimit,
  openTask,
  savedAnswerBecause,
  savedAnswerHeader,
  savedAnswerInTheSameSession,
  savedAnswerReasonOf,
  withoutPullRequestDetails,
  withoutSavedAnswerHeader,
} from "./offline.ts";

function get(path: string, headers: HeadersInit = {}): OfflineRequest {
  return {
    method: "GET",
    url: new URL(path, "https://resolay.example.test").href,
    headers: new Headers(headers),
  };
}

describe("offlineRuleFor", () => {
  test("GET /api/v1/me is saved under the owner rule, which checks who is signed in", () => {
    expect(offlineRuleFor(get("/api/v1/me"))).toEqual({ kind: "owner" });
  });

  test("GET /api/v1/instance is saved as public, because it answers anyone, signed in or not", () => {
    expect(offlineRuleFor(get("/api/v1/instance"))).toEqual({ kind: "public" });
  });

  test.each([
    "/api/v1/projects?limit=200",
    "/api/v1/actors?limit=200&includeDeactivated=true",
    "/api/v1/projects/ENG/members?limit=200",
    "/api/v1/projects/ENG/statuses",
    "/api/v1/labels?project=ENG&limit=200",
    "/api/v1/view-preferences?viewType=myTasks",
    "/api/v1/view-preferences?viewType=outcomeTasks",
  ])("GET %s is saved as the signed-in person's data", (path) => {
    expect(offlineRuleFor(get(path))).toEqual({ kind: "personal" });
  });

  test.each([
    "/api/v1/favorites",
    "/api/v1/outcomes?limit=200&archived=false",
    "/api/v1/outcomes?limit=200&archived=false&timeZone=Asia%2FTokyo",
    "/api/v1/outcomes?limit=200&team=ENG&archived=false",
    "/api/v1/tasks?assignee=me&open=true&sort=priority&limit=200",
    "/api/v1/tasks?assignee=me&open=true&sort=priority&limit=200&cursor=abc",
    "/api/v1/tasks?delegate=me&sort=-updatedAt&limit=200",
    "/api/v1/notifications?includeSnoozed=true&limit=200",
    "/api/v1/notifications?unreadOnly=true&limit=200",
    "/api/v1/outcome-notices",
  ])("GET %s is saved as rows from all teams of the person", (path) => {
    expect(offlineRuleFor(get(path))).toEqual({ kind: "acrossTeams" });
  });

  test("task pages with hand-off lines stay out of the offline cache", () => {
    const list = "/api/v1/tasks?assignee=me&handoffLine=";
    expect(offlineRuleFor(get(`${list}true`))).toBeNull();
    expect(offlineRuleFor(get(`${list}false`))).toEqual({
      kind: "acrossTeams",
    });
  });

  test.each([
    ["/api/v1/tasks/ENG-7?include=relay,graph,pullRequests", "ENG-7"],
    ["/api/v1/tasks/ENG-7", "ENG-7"],
    ["/api/v1/tasks/ENG-7/timeline", "ENG-7"],
    ["/api/v1/tasks/ENG-7/subscribers?limit=200", "ENG-7"],
    ["/api/v1/tasks/ENG%2D7/timeline", "ENG-7"],
  ])("GET %s is saved as part of task %s", (path, ref) => {
    expect(offlineRuleFor(get(path))).toEqual({ kind: "task", ref });
  });

  test.each([
    [
      "/api/v1/outcomes/0190f6a0-0000-7000-8000-00000000000b",
      "0190f6a0-0000-7000-8000-00000000000b",
    ],
    [
      "/api/v1/outcomes/0190f6a0-0000-7000-8000-00000000000b?timeZone=Asia%2FTokyo",
      "0190f6a0-0000-7000-8000-00000000000b",
    ],
    [
      "/api/v1/outcomes/0190f6a0-0000-7000-8000-00000000000b/updates?limit=20",
      "0190f6a0-0000-7000-8000-00000000000b",
    ],
    [
      "/api/v1/tasks?outcome=0190f6a0-0000-7000-8000-00000000000b&rowContext=true&limit=200&sort=priority&archived=false",
      "0190f6a0-0000-7000-8000-00000000000b",
    ],
  ])("GET %s is saved as part of project %s", (path, ref) => {
    expect(offlineRuleFor(get(path))).toEqual({ kind: "outcome", ref });
  });

  test("a task list for a team and project is saved for the team", () => {
    expect(
      offlineRuleFor(
        get(
          "/api/v1/tasks?project=ENG&outcome=0190f6a0-0000-7000-8000-00000000000b",
        ),
      ),
    ).toEqual({ kind: "team", ref: "ENG" });
  });

  test.each(["POST", "PATCH", "PUT", "DELETE"])(
    "a %s is never saved, because the offline copy is read-only",
    (method) => {
      expect(
        offlineRuleFor({ ...get("/api/v1/tasks/ENG-7"), method }),
      ).toBeNull();
    },
  );

  test.each([
    "/api/v1/webhooks/0195f3a4-0000-7000-8000-000000000001",
    "/api/v1/agents/0195f3a4-0000-7000-8000-000000000002/webhook",
  ])("the webhook route %s is never saved", (path) => {
    expect(offlineRuleFor(get(path))).toBeNull();
  });

  test("the comments alone, which a preview reads, do not count as an opened task", () => {
    expect(
      offlineRuleFor(get("/api/v1/tasks/ENG-7?include=comments")),
    ).toBeNull();
  });

  test("a request with an authorization header is never saved, because it acts for a token, not the signed-in person", () => {
    expect(
      offlineRuleFor(get("/api/v1/me", { authorization: "Bearer secret" })),
    ).toBeNull();
  });

  test.each([
    "/api/v1/auth/logout",
    "/api/v1/auth/sso/okta/start",
    "/api/v1/auth/sso/okta/callback?code=abc",
  ])("the sign-in route %s is never saved", (path) => {
    expect(offlineRuleFor(get(path))).toBeNull();
  });

  test.each([
    "/api/v1/me/tokens",
    "/api/v1/me/tokens?limit=200",
    "/api/v1/me/tokens?limit=200&cursor=abc",
  ])(
    "the personal API key list %s is never saved, so no key reaches the offline cache",
    (path) => {
      expect(offlineRuleFor(get(path))).toBeNull();
    },
  );

  test.each([
    "/api/v1/admin/identity-providers?limit=200",
    "/api/v1/admin/identity-provider-presets",
  ])(
    "the admin identity provider route %s is never saved, so no provider configuration reaches the offline cache",
    (path) => {
      expect(offlineRuleFor(get(path))).toBeNull();
    },
  );

  test.each([
    "/api/v1/me/identities",
    "/api/v1/me/notification-settings",
    "/api/v1/me/chat-integrations?limit=200",
  ])(
    "the account route %s is not saved, because no offline screen reads it",
    (path) => {
      expect(offlineRuleFor(get(path))).toBeNull();
    },
  );

  test.each([
    "/api/v1/tasks?project=ENG&limit=200&rowContext=true&handoffLine=true",
    "/api/v1/tasks?subscriber=me",
    "/api/v1/tasks?subscriber=me&open=true&sort=priority&limit=200",
    "/api/v1/tasks?creator=me&sort=-createdAt&limit=200",
    "/api/v1/tasks?activity=me&sort=-myActivityAt&limit=200",
    "/api/v1/tasks?assignee=0190f6a0-0000-7000-8000-00000000000a&limit=200",
    "/api/v1/tasks?view=0190f6a0-0000-7000-8000-00000000000b",
    "/api/v1/tasks?view=0190f6a0-0000-7000-8000-00000000000b&assignee=me",
    "/api/v1/tasks?delegate=me&view=0190f6a0-0000-7000-8000-00000000000b",
  ])(
    "the task list %s is not saved, because only the Assigned list of My tasks is offline",
    (path) => {
      expect(offlineRuleFor(get(path))).toBeNull();
    },
  );

  test("the display options of a My tasks tab that is not offline are not saved", () => {
    const path = "/api/v1/view-preferences?viewType=myTasksCreatedByMe";
    expect(offlineRuleFor(get(path))).toBeNull();
  });

  test.each([
    "/api/v1/view-preferences?viewType=allTasks&project=ENG",
    "/api/v1/tasks?project=ENG&sort=priority&limit=200&rowContext=true",
  ])("GET %s belongs to the team", (path) => {
    expect(offlineRuleFor(get(path))).toEqual({ kind: "team", ref: "ENG" });
  });

  test.each([
    "/api/v1/tasks?outcome=0190f6a0-0000-7000-8000-00000000000b&archived=true",
    "/api/v1/agents?limit=200",
    "/api/v1/projects/ENG",
    "/api/v1/projects/ENG/chat-integrations?limit=200",
    "/api/v1/tasks/ENG-7/graph",
    "/api/v1/tasks/ENG-7/comments",
    "/api/v1/tasks/ENG-7/subscribers/me",
    "/api/v1/webhooks",
    "/api/v1/openapi.json",
    "/sw.js",
    "/tasks/ENG-7",
  ])("%s is not saved, because no offline screen reads it", (path) => {
    expect(offlineRuleFor(get(path))).toBeNull();
  });
});

describe("changesSession", () => {
  test.each([
    "/api/v1/auth/login",
    "/api/v1/auth/logout",
    "/api/v1/auth/sso/okta/start",
    "/api/v1/auth/sso/okta/callback?code=abc",
    "/api/v1/setup",
    "/api/v1/invite-tokens/abc/accept",
    "/api/v1/sign-in-links/abc",
    "/api/v1/auth/invite/accept",
    "/api/v1/auth/sign-in-link",
  ])(
    "%s may sign a different person in or out, so the person's saved data is forgotten",
    (path) => {
      expect(changesSession({ ...get(path), method: "POST" })).toBe(true);
    },
  );

  test.each([
    "/api/v1/me",
    "/api/v1/invite-tokens/abc",
    "/api/v1/sign-in-links/abc",
    "/api/v1/tasks/ENG-7",
    "/sign-in",
  ])("%s keeps the session", (path) => {
    expect(changesSession(get(path))).toBe(false);
  });

  test.each(["/api/v1/invite-preview", "/api/v1/sign-in-link-preview"])(
    "a POST to %s keeps the session",
    (path) => {
      expect(changesSession({ ...get(path), method: "POST" })).toBe(false);
    },
  );
});

describe("the saved answer header", () => {
  test.each(["network", "server"] as const)(
    "a saved answer returned because of %s carries that reason, with its own status, headers and body",
    async (reason) => {
      const saved = Response.json(
        { title: "Pack the tent" },
        { status: 200, headers: { etag: '"7"' } },
      );
      const marked = savedAnswerBecause(saved, reason);
      expect(savedAnswerReasonOf(marked)).toBe(reason);
      expect(marked.status).toBe(200);
      expect(marked.headers.get("etag")).toBe('"7"');
      expect(await marked.json()).toEqual({ title: "Pack the tent" });
    },
  );

  test("an answer from the network loses the header, so a server or proxy cannot claim to be a saved answer", async () => {
    const forged = Response.json(
      { title: "Pack the tent" },
      { status: 503, headers: { [savedAnswerHeader]: "network", etag: '"7"' } },
    );
    const stripped = withoutSavedAnswerHeader(forged);
    expect(savedAnswerReasonOf(stripped)).toBeNull();
    expect(stripped.status).toBe(503);
    expect(stripped.headers.get("etag")).toBe('"7"');
    expect(await stripped.json()).toEqual({ title: "Pack the tent" });
  });

  test("an answer from the network without the header is passed on as it is", () => {
    const response = new Response(null, { status: 204 });
    expect(withoutSavedAnswerHeader(response)).toBe(response);
  });

  test.each(["", "Network", "proxy", "network, server"])(
    "the value %j is no reason, and an absent header is none either",
    (value) => {
      expect(
        savedAnswerReasonOf(
          new Response(null, { headers: { [savedAnswerHeader]: value } }),
        ),
      ).toBeNull();
      expect(savedAnswerReasonOf(new Response(null))).toBeNull();
    },
  );
});

describe("pull request details in an answer that is saved", () => {
  test("every link of a task loses its details, and the task keeps its other fields, its status and its headers", async () => {
    const link = { url: "https://github.com/acme/web/pull/7", title: "Typed" };
    const details = { title: "Add export", state: "open" };
    const answer = Response.json(
      { title: "Pack the tent", pullRequests: [{ ...link, details }, link] },
      { status: 200, headers: { etag: '"7"' } },
    );

    const saved = await withoutPullRequestDetails(answer);

    expect(saved.status).toBe(200);
    expect(saved.headers.get("etag")).toBe('"7"');
    expect(await saved.json()).toEqual({
      title: "Pack the tent",
      pullRequests: [
        { ...link, details: null },
        { ...link, details: null },
      ],
    });
    expect(await answer.json()).toMatchObject({
      pullRequests: [{ details }, link],
    });
  });

  test("the state is left out of a task and of every task in a list, which keep their other fields", async () => {
    const task = { title: "Pack the tent", pullRequestCount: 1 };
    const shown = { ...task, pullRequestState: "open" };
    const saved = { ...task, pullRequestState: null };
    const list = { data: [shown, shown], nextCursor: null };
    const cleaned = async (answer: object) =>
      (await withoutPullRequestDetails(Response.json(answer))).json();

    expect(await cleaned(shown)).toEqual(saved);
    expect(await cleaned(list)).toEqual({ ...list, data: [saved, saved] });
  });

  test.each([
    ["without links", Response.json({ title: "Pack the tent" })],
    ["that is not JSON", new Response("<p>Pack the tent</p>")],
  ])("an answer %s is saved as it is", async (_name, answer) => {
    expect(await withoutPullRequestDetails(answer)).toBe(answer);
  });
});

describe("a saved answer as a fallback", () => {
  const saved = () => Response.json({ title: "Pack the tent" });
  const sameSession = () => false;

  test("the saved answer is returned with its reason while the session is the one the request started in", async () => {
    const fallback = await savedAnswerInTheSameSession({
      lookUp: async () => saved(),
      sessionChanged: sameSession,
      reason: "server",
    });
    expect(fallback && savedAnswerReasonOf(fallback)).toBe("server");
  });

  test("nothing saved is a miss", async () => {
    expect(
      await savedAnswerInTheSameSession({
        lookUp: async () => undefined,
        sessionChanged: sameSession,
        reason: "network",
      }),
    ).toBeNull();
  });

  test("a session that changes while the cache is being read is a miss, so another person's saved answer is never returned", async () => {
    let session = 1;
    const startedIn = session;
    let finishTheLookup = (_: Response) => {};
    const fallback = savedAnswerInTheSameSession({
      lookUp: () =>
        new Promise<Response>((resolve) => {
          finishTheLookup = resolve;
        }),
      sessionChanged: () => startedIn !== session,
      reason: "server",
    });
    session += 1;
    finishTheLookup(saved());
    expect(await fallback).toBeNull();
  });

  test("a cache that cannot be read is a miss", async () => {
    expect(
      await savedAnswerInTheSameSession({
        lookUp: () => Promise.reject(new Error("The cache is unavailable")),
        sessionChanged: sameSession,
        reason: "server",
      }),
    ).toBeNull();
  });
});

describe("answering from the network first", () => {
  const unreadableCache = (reason: "network" | "server") =>
    savedAnswerInTheSameSession({
      lookUp: () => Promise.reject(new Error("The cache is unavailable")),
      sessionChanged: () => false,
      reason,
    });
  const savedTent = async (reason: "network" | "server") =>
    savedAnswerBecause(Response.json({ title: "Pack the tent" }), reason);
  const forgedUnavailable = () =>
    Response.json(
      { title: "Service unavailable" },
      { status: 503, headers: { [savedAnswerHeader]: "network" } },
    );

  test("an answer that is not a 5xx is returned without the header and is savable", async () => {
    const { response, savable } = await answerNetworkFirst(
      async () =>
        new Response("fresh", { headers: { [savedAnswerHeader]: "server" } }),
      savedTent,
    );
    expect(savable).toBe(true);
    expect(response.headers.has(savedAnswerHeader)).toBe(false);
    expect(await response.text()).toBe("fresh");
  });

  test("a 5xx with a saved answer returns the saved answer marked server, and the 5xx is not savable", async () => {
    const { response, savable } = await answerNetworkFirst(
      async () => forgedUnavailable(),
      savedTent,
    );
    expect(savable).toBe(false);
    expect(response.status).toBe(200);
    expect(savedAnswerReasonOf(response)).toBe("server");
  });

  test("a network failure with a saved answer returns the saved answer marked network", async () => {
    const { response, savable } = await answerNetworkFirst(
      () => Promise.reject(new TypeError("Failed to fetch")),
      savedTent,
    );
    expect(savable).toBe(false);
    expect(savedAnswerReasonOf(response)).toBe("network");
  });

  test("a 5xx without a saved answer passes through with its status and body, without the header, and is not savable", async () => {
    const { response, savable } = await answerNetworkFirst(
      async () => forgedUnavailable(),
      async () => null,
    );
    expect(savable).toBe(false);
    expect(response.status).toBe(503);
    expect(response.headers.has(savedAnswerHeader)).toBe(false);
    expect(await response.json()).toEqual({ title: "Service unavailable" });
  });

  test("a network failure without a saved answer rejects with the network's own error", async () => {
    const networkError = new TypeError("Failed to fetch");
    await expect(
      answerNetworkFirst(
        () => Promise.reject(networkError),
        async () => null,
      ),
    ).rejects.toBe(networkError);
  });

  test("a 5xx while the cache cannot be read passes the 5xx through instead of failing the request", async () => {
    const { response } = await answerNetworkFirst(
      async () => forgedUnavailable(),
      unreadableCache,
    );
    expect(response.status).toBe(503);
    expect(response.headers.has(savedAnswerHeader)).toBe(false);
  });

  test("a network failure while the cache cannot be read rejects with the network's own error, not the cache's", async () => {
    const networkError = new TypeError("Failed to fetch");
    await expect(
      answerNetworkFirst(() => Promise.reject(networkError), unreadableCache),
    ).rejects.toBe(networkError);
  });
});

describe("forgetting the person's saved answers", () => {
  const done = async () => {};
  const refused = (what: string) => () => Promise.reject(new Error(what));

  test("it is not over until the answers are deleted, and the whole cache is kept", async () => {
    let answersDeleted = false;
    let finishDeleting = () => {};
    const forgetEveryAnswer = vi.fn(done);
    const forgotten = forgetSavedAnswers({
      forgetThePersonsAnswers: () =>
        new Promise<void>((resolve) => {
          finishDeleting = () => {
            answersDeleted = true;
            resolve();
          };
        }),
      forgetEveryAnswer,
      openTheLiveCache: async () => "the live cache",
    });
    let over = false;
    void forgotten.then(() => {
      over = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(over).toBe(false);
    finishDeleting();
    expect(await forgotten).toBe("the live cache");
    expect(answersDeleted).toBe(true);
    expect(forgetEveryAnswer).not.toHaveBeenCalled();
  });

  test("when the whole-cache deletion fails too, the step fails with that error", async () => {
    await expect(
      forgetSavedAnswers({
        forgetThePersonsAnswers: refused("The cache cannot be read"),
        forgetEveryAnswer: refused("The cache cannot be deleted"),
        openTheLiveCache: done,
      }),
    ).rejects.toThrow("The cache cannot be deleted");
  });

  test("it hands back a cache opened after the forgetting, so a save that follows lands in the live cache and not in a deleted one", async () => {
    const caches = new Map([["resolay-api", new Map<string, string>()]]);
    const open = async () => {
      const live = caches.get("resolay-api") ?? new Map<string, string>();
      caches.set("resolay-api", live);
      return live;
    };
    const heldBeforeForgetting = await open();
    const liveCache = await forgetSavedAnswers({
      forgetThePersonsAnswers: refused("The cache cannot be read"),
      forgetEveryAnswer: async () => caches.delete("resolay-api"),
      openTheLiveCache: open,
    });
    liveCache.set("/api/v1/me", "the new person");
    expect(liveCache).not.toBe(heldBeforeForgetting);
    expect((await open()).get("/api/v1/me")).toBe("the new person");
    expect(heldBeforeForgetting.size).toBe(0);
  });

  test("when deleting the person's answers fails, every saved answer is deleted, so none is served to the next session", async () => {
    const forgetEveryAnswer = vi.fn(done);
    await forgetSavedAnswers({
      forgetThePersonsAnswers: refused("The cache cannot be read"),
      forgetEveryAnswer,
      openTheLiveCache: done,
    });
    expect(forgetEveryAnswer).toHaveBeenCalledTimes(1);
  });
});

describe("isServerError", () => {
  test.each([500, 502, 503, 599])("%i is a server error", (status) => {
    expect(isServerError(status)).toBe(true);
  });

  test.each([200, 304, 401, 404, 499, 600])(
    "%i is not a server error",
    (status) => {
      expect(isServerError(status)).toBe(false);
    },
  );
});

describe("openTask", () => {
  const fifty = Array.from({ length: 50 }, (_, index) => `ENG-${index + 1}`);

  test("the opened task goes to the front of the order", () => {
    expect(openTask(["ENG-1", "ENG-2"], "ENG-3")).toEqual({
      order: ["ENG-3", "ENG-1", "ENG-2"],
      evicted: [],
    });
  });

  test("reopening a task moves it to the front without listing it twice", () => {
    expect(openTask(["ENG-1", "ENG-2", "ENG-3"], "ENG-3")).toEqual({
      order: ["ENG-3", "ENG-1", "ENG-2"],
      evicted: [],
    });
  });

  test("50 tasks are kept, and opening a 51st evicts the one opened longest ago", () => {
    const { order, evicted } = openTask(fifty, "ENG-51");
    expect(offlineTaskLimit).toBe(50);
    expect(order).toEqual(["ENG-51", ...fifty.slice(0, 49)]);
    expect(evicted).toEqual(["ENG-50"]);
  });

  test("reopening one of the 50 evicts nothing", () => {
    const { order, evicted } = openTask(fifty, "ENG-50");
    expect(order).toEqual(["ENG-50", ...fifty.slice(0, 49)]);
    expect(evicted).toEqual([]);
  });
});
