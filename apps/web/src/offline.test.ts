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
    "/api/v1/tasks?holder=me&open=true&sort=priority&limit=200",
    "/api/v1/tasks?holder=me&open=true&sort=priority&limit=200&cursor=abc",
    "/api/v1/tasks?holder=me&sort=-updatedAt&limit=200",
    "/api/v1/notifications?includeSnoozed=true&limit=200",
    "/api/v1/notifications?unreadOnly=true&limit=200",
    "/api/v1/actors?limit=200",
    "/api/v1/projects/ENG/members?limit=200",
    "/api/v1/projects/ENG/statuses",
    "/api/v1/labels?project=ENG&limit=200",
    "/api/v1/view-preferences?viewType=myTasks",
  ])("GET %s is saved as the signed-in person's data", (path) => {
    expect(offlineRuleFor(get(path))).toEqual({ kind: "personal" });
  });

  test.each([
    ["/api/v1/tasks/ENG-7?include=relay,graph", "ENG-7"],
    ["/api/v1/tasks/ENG-7", "ENG-7"],
    ["/api/v1/tasks/ENG-7/timeline", "ENG-7"],
    ["/api/v1/tasks/ENG-7/subscribers?limit=200", "ENG-7"],
    ["/api/v1/tasks/ENG%2D7/timeline", "ENG-7"],
  ])("GET %s is saved as part of task %s", (path, ref) => {
    expect(offlineRuleFor(get(path))).toEqual({ kind: "task", ref });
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
    ["POST", "/api/v1/webhooks"],
    ["PATCH", "/api/v1/webhooks/0195f3a4-0000-7000-8000-000000000001"],
    ["PUT", "/api/v1/agents/0195f3a4-0000-7000-8000-000000000002/webhook"],
    ["GET", "/api/v1/webhooks/0195f3a4-0000-7000-8000-000000000001"],
    ["GET", "/api/v1/agents/0195f3a4-0000-7000-8000-000000000002/webhook"],
  ])(
    "a %s to %s is never saved, so no custom header reaches the offline cache",
    (method, path) => {
      expect(offlineRuleFor({ ...get(path), method })).toBeNull();
    },
  );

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
    "/api/v1/tasks?project=ENG&sort=priority&limit=200",
    "/api/v1/tasks?subscriber=me",
    "/api/v1/tasks?subscriber=me&open=true&sort=priority&limit=200",
    "/api/v1/tasks?creator=me&sort=-createdAt&limit=200",
    "/api/v1/tasks?activity=me&sort=-myActivityAt&limit=200",
    "/api/v1/tasks?assignee=me&open=true&sort=priority&limit=200",
    "/api/v1/tasks?delegate=me&open=true&sort=priority&limit=200",
  ])(
    "the task list %s is not saved, because only the Assigned list of My tasks is offline",
    (path) => {
      expect(offlineRuleFor(get(path))).toBeNull();
    },
  );

  test.each([
    "/api/v1/view-preferences?viewType=allTasks&project=ENG",
    "/api/v1/view-preferences?viewType=myTasksCreatedByMe",
  ])(
    "the display options %s are not saved, because only the Assigned list of My tasks is offline",
    (path) => {
      expect(offlineRuleFor(get(path))).toBeNull();
    },
  );

  test.each([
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
  ])(
    "%s may sign a different person in or out, so the person's saved data is forgotten",
    (path) => {
      expect(changesSession({ ...get(path), method: "POST" })).toBe(true);
    },
  );

  test.each([
    "/api/v1/me",
    "/api/v1/invite-tokens/abc",
    "/api/v1/tasks/ENG-7",
    "/sign-in",
  ])("%s keeps the session", (path) => {
    expect(changesSession(get(path))).toBe(false);
  });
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
  const unwatched = () => {};

  test("it is not over until the answers are deleted, even when the push unsubscription fails first", async () => {
    let answersDeleted = false;
    let finishDeleting = () => {};
    const forgotten = forgetSavedAnswers({
      forgetThePersonsAnswers: () =>
        new Promise<void>((resolve) => {
          finishDeleting = () => {
            answersDeleted = true;
            resolve();
          };
        }),
      forgetEveryAnswer: done,
      unsubscribeFromPush: refused("The push service is unreachable"),
      keepAlive: unwatched,
      openTheLiveCache: done,
    });
    let over = false;
    void forgotten.then(() => {
      over = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(over).toBe(false);
    finishDeleting();
    await forgotten;
    expect(answersDeleted).toBe(true);
  });

  test("a failed push unsubscription does not fail it, and the whole cache is kept", async () => {
    const forgetEveryAnswer = vi.fn(done);
    await expect(
      forgetSavedAnswers({
        forgetThePersonsAnswers: done,
        forgetEveryAnswer,
        unsubscribeFromPush: refused("The push service is unreachable"),
        keepAlive: unwatched,
        openTheLiveCache: async () => "the live cache",
      }),
    ).resolves.toBe("the live cache");
    expect(forgetEveryAnswer).not.toHaveBeenCalled();
  });

  function held() {
    let settle = () => {};
    const work = new Promise<void>((resolve) => {
      settle = resolve;
    });
    return { start: vi.fn(() => work), settle };
  }

  async function isOver(step: Promise<unknown>): Promise<boolean> {
    let over = false;
    void step.then(() => {
      over = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    return over;
  }

  test("the step is over once the answers are deleted, while a push unsubscription that never settles is handed to the caller to keep alive", async () => {
    const push = held();
    const keptAlive: Promise<void>[] = [];
    const forgotten = forgetSavedAnswers({
      forgetThePersonsAnswers: done,
      forgetEveryAnswer: done,
      unsubscribeFromPush: push.start,
      keepAlive: (unsubscription) => keptAlive.push(unsubscription),
      openTheLiveCache: async () => "the live cache",
    });
    expect(await forgotten).toBe("the live cache");
    expect(push.start).toHaveBeenCalledTimes(1);
    expect(keptAlive).toHaveLength(1);
    expect(await isOver(Promise.all(keptAlive))).toBe(false);
    push.settle();
    await Promise.all(keptAlive);
  });

  test("the unsubscription handed to the caller settles without an error when the push service refuses", async () => {
    const keptAlive: Promise<void>[] = [];
    await forgetSavedAnswers({
      forgetThePersonsAnswers: done,
      forgetEveryAnswer: done,
      unsubscribeFromPush: refused("The push service is unreachable"),
      keepAlive: (unsubscription) => keptAlive.push(unsubscription),
      openTheLiveCache: done,
    });
    await expect(Promise.all(keptAlive)).resolves.toEqual([undefined]);
  });

  test("the deletion and the push unsubscription start at the same time, neither waiting for the other", async () => {
    const deletion = held();
    const push = held();
    const forgotten = forgetSavedAnswers({
      forgetThePersonsAnswers: deletion.start,
      forgetEveryAnswer: done,
      unsubscribeFromPush: push.start,
      keepAlive: unwatched,
      openTheLiveCache: done,
    });
    await isOver(forgotten);
    expect(deletion.start).toHaveBeenCalledTimes(1);
    expect(push.start).toHaveBeenCalledTimes(1);
    deletion.settle();
    push.settle();
    await forgotten;
  });

  test("a failed per-person deletion starts the whole-cache deletion before the push unsubscription settles", async () => {
    const everything = held();
    const push = held();
    const forgotten = forgetSavedAnswers({
      forgetThePersonsAnswers: refused("The cache cannot be read"),
      forgetEveryAnswer: everything.start,
      unsubscribeFromPush: push.start,
      keepAlive: unwatched,
      openTheLiveCache: done,
    });
    expect(await isOver(forgotten)).toBe(false);
    expect(everything.start).toHaveBeenCalledTimes(1);
    push.settle();
    expect(await isOver(forgotten)).toBe(false);
    everything.settle();
    await forgotten;
  });

  test("when the whole-cache deletion fails too, the step fails with that error, whatever the push unsubscription did", async () => {
    await expect(
      forgetSavedAnswers({
        forgetThePersonsAnswers: refused("The cache cannot be read"),
        forgetEveryAnswer: refused("The cache cannot be deleted"),
        unsubscribeFromPush: refused("The push service is unreachable"),
        keepAlive: unwatched,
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
      unsubscribeFromPush: done,
      keepAlive: unwatched,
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
      unsubscribeFromPush: done,
      keepAlive: unwatched,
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
