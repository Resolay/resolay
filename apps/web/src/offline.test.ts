import { describe, expect, test } from "vitest";
import {
  changesSession,
  isServerError,
  type OfflineRequest,
  offlineRuleFor,
  offlineTaskLimit,
  openTask,
  savedAnswerBecause,
  savedAnswerHeader,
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
  test("it is named resolay-saved-answer", () => {
    expect(savedAnswerHeader).toBe("resolay-saved-answer");
  });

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
