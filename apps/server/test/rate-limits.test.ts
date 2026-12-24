import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { problemType, sessionCookieName } from "@resolay/schema";
import { describe, expect, onTestFinished, test } from "vitest";
import { database } from "../src/db/client.ts";
import { parseTrustedProxies } from "../src/http/client-address.ts";
import {
  addressBucket,
  type Bucket,
  chatTestBucket,
  pruneIdleBuckets,
  requestsPerHour,
  spendRequest,
  startPruningIdleBuckets,
} from "../src/http/rate-limit.ts";
import { loadWebApp, type WebApp } from "../src/http/web-app.ts";
import {
  appFor,
  type Credentials,
  type Sent,
  send,
  sendForm,
  type TestApp,
} from "./client.ts";
import { createDatabase, type TestDatabase } from "./database.ts";
import {
  addAgent,
  addUser,
  agentToken,
  basicAuthorization,
  oauthToken,
  personalToken,
  requestToken,
  setUpWorkspace,
} from "./fixtures.ts";
import { refused } from "./task-fixtures.ts";

const slow = { timeout: 120_000 };
const proxy = "192.0.2.1";
const startOfTheHour = Date.parse("2030-01-01T00:00:00.000Z");
const hourMs = 3_600_000;
const grant = { grant_type: "client_credentials", scope: "read" };

const via = (address: string) => ({
  peer: proxy,
  headers: { "x-forwarded-for": address },
});

async function limitedWorkspace() {
  const workspace = await setUpWorkspace();
  let elapsedMs = 0;
  const now = () => new Date(startOfTheHour + elapsedMs);
  return {
    ...workspace,
    app: appFor(workspace, { now, trustedProxies: parseTrustedProxies(proxy) }),
    now,
    advance: (ms: number) => {
      elapsedMs += ms;
    },
  };
}

type LimitedWorkspace = Awaited<ReturnType<typeof limitedWorkspace>>;

const actorBucket = (
  actorId: string,
  kind: "human" | "agent" = "human",
): Bucket => ({
  key: `actor:${actorId}`,
  requestsPerHour: requestsPerHour[kind],
});

const oauthBucket = (userId: string): Bucket => ({
  key: `oauth:${userId}`,
  requestsPerHour: requestsPerHour.oauth,
});

const connectionsToFillWith = 3;

async function spendRequests(
  { pool, now }: Pick<LimitedWorkspace, "pool" | "now">,
  bucket: Bucket,
  count: number,
): Promise<void> {
  const db = database(pool);
  const lanes = Array.from({ length: connectionsToFillWith }, (_, lane) =>
    Math.floor((count + lane) / connectionsToFillWith),
  );
  const spends = await Promise.all(
    lanes.map(async (inLane) => {
      let allowed = 0;
      for (let spent = 0; spent < inLane; spent++) {
        if ((await spendRequest(db, bucket, now())).allowed) allowed++;
      }
      return allowed;
    }),
  );
  expect(spends.reduce((sum, allowed) => sum + allowed, 0)).toBe(count);
}

function getUnparsed(
  app: TestApp,
  path: string,
  address: string,
  as: Credentials = { kind: "anonymous" },
) {
  const cookie =
    as.kind === "session" ? `${sessionCookieName}=${as.sessionId}` : "";
  return app.request(
    path,
    { headers: { ...via(address).headers, cookie } },
    { incoming: { socket: { remoteAddress: proxy } } },
  );
}

function requestHeaders(sent: Pick<Sent, "headers">) {
  return {
    limit: sent.headers.get("x-ratelimit-requests-limit"),
    remaining: sent.headers.get("x-ratelimit-requests-remaining"),
    reset: sent.headers.get("x-ratelimit-requests-reset"),
  };
}

const uncounted = { limit: null, remaining: null, reset: null };

async function bucketLevels({ pool }: Pick<TestDatabase, "pool">) {
  const { rows } = await pool.query<{ key: string; level: number }>(
    "SELECT key, level FROM rate_limit_bucket ORDER BY key",
  );
  return rows;
}

const me = (app: TestApp, as: Credentials) =>
  send(app, "GET", "/api/v1/me", { as });

const instanceFrom = (app: TestApp, address: string) =>
  send(app, "GET", "/api/v1/instance", via(address));

async function personWithTwoTokens(
  workspace: LimitedWorkspace,
  handle: string,
) {
  const person = await addUser(workspace, handle);
  return {
    id: person.id,
    session: person.credentials,
    first: await personalToken(workspace, person.credentials, ["read"]),
    second: await personalToken(workspace, person.credentials, ["read"]),
  };
}

async function agentWithToken(workspace: LimitedWorkspace, handle: string) {
  const agent = await addAgent(workspace, handle);
  return { id: agent.id, token: await agentToken(workspace, agent, ["read"]) };
}

describe("request rate limits", () => {
  test(
    "a person's 2,501st request in an hour across two personal access tokens answers 429 rate-limited with Retry-After and the three headers, and one request fits again after 1.44 seconds and not before",
    slow,
    async () => {
      const workspace = await limitedWorkspace();
      const ada = await personWithTwoTokens(workspace, "ada");
      await spendRequests(workspace, actorBucket(ada.id), 2498);
      expect((await me(workspace.app, ada.first)).status).toBe(200);
      const last = await me(workspace.app, ada.second);
      expect([last.status, requestHeaders(last).remaining]).toEqual([200, "0"]);

      const over = await me(workspace.app, ada.first);
      refused(over, "rate-limited");
      expect(over.headers.get("content-type")).toBe("application/problem+json");
      expect(over.headers.get("retry-after")).toBe("2");
      expect(requestHeaders(over)).toEqual({
        limit: "2500",
        remaining: "0",
        reset: String(startOfTheHour + hourMs),
      });

      workspace.advance(1439);
      const tooSoon = await me(workspace.app, ada.second);
      refused(tooSoon, "rate-limited");
      expect(tooSoon.headers.get("retry-after")).toBe("1");
      workspace.advance(1);
      expect((await me(workspace.app, ada.second)).status).toBe(200);
      refused(await me(workspace.app, ada.first), "rate-limited");
    },
  );

  test(
    "an agent's 5,001st request in an hour answers 429 rate-limited with Retry-After and the three headers, and one request fits again after 0.72 seconds and not before",
    slow,
    async () => {
      const workspace = await limitedWorkspace();
      const bot = await agentWithToken(workspace, "bot");
      await spendRequests(workspace, actorBucket(bot.id, "agent"), 4999);
      const last = await me(workspace.app, bot.token);
      expect([last.status, requestHeaders(last).remaining]).toEqual([200, "0"]);

      const over = await me(workspace.app, bot.token);
      refused(over, "rate-limited");
      expect(over.headers.get("retry-after")).toBe("1");
      expect(requestHeaders(over)).toEqual({
        limit: "5000",
        remaining: "0",
        reset: String(startOfTheHour + hourMs),
      });

      workspace.advance(719);
      refused(await me(workspace.app, bot.token), "rate-limited");
      workspace.advance(1);
      expect((await me(workspace.app, bot.token)).status).toBe(200);
    },
  );

  test(
    "a person's 5,001st request in an hour with OAuth tokens from two MCP clients answers 429 rate-limited with Retry-After and the three headers, and one request fits again after 0.72 seconds and not before, leaving the person's personal token bucket untouched",
    slow,
    async () => {
      const workspace = await limitedWorkspace();
      const ada = await personWithTwoTokens(workspace, "ada");
      const first = await oauthToken(workspace, ada.id);
      const second = await oauthToken(workspace, ada.id);
      const meOverMcp = (as: Credentials) =>
        send(workspace.app, "GET", "/api/v1/me", { as, mcpEndpoint: "/mcp" });
      await spendRequests(workspace, oauthBucket(ada.id), 4998);
      expect((await meOverMcp(first)).status).toBe(200);
      const last = await meOverMcp(second);
      expect([last.status, requestHeaders(last).remaining]).toEqual([200, "0"]);

      const over = await meOverMcp(first);
      refused(over, "rate-limited");
      expect(over.headers.get("retry-after")).toBe("1");
      expect(requestHeaders(over)).toEqual({
        limit: "5000",
        remaining: "0",
        reset: String(startOfTheHour + hourMs),
      });
      const toolCall = await workspace.app.request("/mcp", {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          authorization: `Bearer ${second.secret}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "whoami", arguments: {} },
        }),
      });
      expect(await toolCall.json()).toMatchObject({
        result: {
          isError: true,
          structuredContent: { type: problemType("rate-limited") },
        },
      });

      workspace.advance(719);
      refused(await meOverMcp(second), "rate-limited");
      workspace.advance(1);
      expect((await meOverMcp(second)).status).toBe(200);
      expect(requestHeaders(await me(workspace.app, ada.first))).toMatchObject({
        limit: "2500",
        remaining: "2499",
      });
    },
  );

  test(
    "the 601st request without valid credentials from one address answers 429, and requests with a bad token get 401 and count among the 600",
    slow,
    async () => {
      const workspace = await limitedWorkspace();
      const address = "198.51.100.7";
      const badToken = {
        kind: "token",
        secret: `rsp_${"0".repeat(43)}`,
      } as const;
      const withBadToken = () =>
        send(workspace.app, "GET", "/api/v1/me", {
          as: badToken,
          ...via(address),
        });
      await spendRequests(workspace, addressBucket(address), 597);
      const anonymous = await instanceFrom(workspace.app, address);
      expect([anonymous.status, requestHeaders(anonymous).remaining]).toEqual([
        200,
        "2",
      ]);
      for (const remaining of ["1", "0"]) {
        const unknown = await withBadToken();
        refused(unknown, "unauthenticated");
        expect(requestHeaders(unknown)).toMatchObject({
          limit: "600",
          remaining,
        });
      }

      const over = await withBadToken();
      refused(over, "rate-limited");
      expect(over.headers.get("retry-after")).toBe("6");
      expect(requestHeaders(over)).toEqual({
        limit: "600",
        remaining: "0",
        reset: String(startOfTheHour + hourMs),
      });
      refused(await instanceFrom(workspace.app, address), "rate-limited");

      const neighbour = await instanceFrom(workspace.app, "198.51.100.8");
      expect([neighbour.status, requestHeaders(neighbour).remaining]).toEqual([
        200,
        "599",
      ]);
    },
  );

  test(
    "addresses in one IPv6 /64 share the bucket of requests without credentials, and another /64 has its own",
    slow,
    async () => {
      const workspace = await limitedWorkspace();
      await spendRequests(workspace, addressBucket("2001:db8:0:64::1"), 600);
      refused(
        await instanceFrom(workspace.app, "2001:db8:0:64:ffff:ffff:ffff:fffe"),
        "rate-limited",
      );
      const elsewhere = await instanceFrom(workspace.app, "2001:db8:0:65::1");
      expect([elsewhere.status, requestHeaders(elsewhere).remaining]).toEqual([
        200,
        "599",
      ]);
    },
  );

  test(
    "a request from a peer that is not a trusted proxy is counted by the peer's address, whatever X-Forwarded-For it sends",
    slow,
    async () => {
      const workspace = await limitedWorkspace();
      const peer = "203.0.113.77";
      const forging = (address: string) =>
        send(workspace.app, "GET", "/api/v1/instance", {
          peer,
          headers: { "x-forwarded-for": address },
        });
      await spendRequests(workspace, addressBucket(peer), 599);
      const last = await forging("198.51.100.1");
      expect([last.status, requestHeaders(last).remaining]).toEqual([200, "0"]);
      refused(await forging("198.51.100.2"), "rate-limited");
      expect(await bucketLevels(workspace)).not.toContainEqual(
        expect.objectContaining({ key: "ip:198.51.100.2/32" }),
      );
    },
  );

  test(
    "requests with a session cookie are never limited, carry no X-RateLimit-Requests headers and spend nothing, even when the person's token bucket and the address bucket are full",
    slow,
    async () => {
      const workspace = await limitedWorkspace();
      const address = "203.0.113.9";
      const ada = await personWithTwoTokens(workspace, "ada");
      await spendRequests(workspace, actorBucket(ada.id), 2500);
      await spendRequests(workspace, addressBucket(address), 600);
      refused(await me(workspace.app, ada.first), "rate-limited");
      const before = await bucketLevels(workspace);

      const signedIn = await send(workspace.app, "GET", "/api/v1/me", {
        as: ada.session,
        ...via(address),
      });
      expect(signedIn.status).toBe(200);
      expect(requestHeaders(signedIn)).toEqual(uncounted);
      expect(await bucketLevels(workspace)).toEqual(before);
    },
  );

  test("each counted answer says how many requests remain, and Reset is the epoch millisecond at which the bucket is empty again", async () => {
    const workspace = await limitedWorkspace();
    const ada = await personWithTwoTokens(workspace, "ada");
    expect(requestHeaders(await me(workspace.app, ada.first))).toEqual({
      limit: "2500",
      remaining: "2499",
      reset: String(startOfTheHour + 1440),
    });
    expect(requestHeaders(await me(workspace.app, ada.second))).toEqual({
      limit: "2500",
      remaining: "2498",
      reset: String(startOfTheHour + 2880),
    });
    workspace.advance(2880);
    expect(requestHeaders(await me(workspace.app, ada.first))).toEqual({
      limit: "2500",
      remaining: "2499",
      reset: String(startOfTheHour + 2880 + 1440),
    });
  });

  test(
    "a person's bucket, another person's and an agent's are independent",
    slow,
    async () => {
      const workspace = await limitedWorkspace();
      const ada = await personWithTwoTokens(workspace, "ada");
      const bob = await personWithTwoTokens(workspace, "bob");
      const bot = await agentWithToken(workspace, "bot");
      await spendRequests(workspace, actorBucket(ada.id), 2500);
      refused(await me(workspace.app, ada.first), "rate-limited");
      expect(requestHeaders(await me(workspace.app, bob.first)).remaining).toBe(
        "2499",
      );
      expect(requestHeaders(await me(workspace.app, bot.token)).remaining).toBe(
        "4999",
      );

      await spendRequests(workspace, actorBucket(bot.id, "agent"), 4999);
      refused(await me(workspace.app, bot.token), "rate-limited");
      expect(requestHeaders(await me(workspace.app, bob.first)).remaining).toBe(
        "2498",
      );
    },
  );

  test("the OpenAPI document and an unknown path under /api/v1 are counted", async () => {
    const workspace = await limitedWorkspace();
    const address = "198.51.100.20";
    const document = await send(
      workspace.app,
      "GET",
      "/api/v1/openapi.json",
      via(address),
    );
    expect([document.status, requestHeaders(document).remaining]).toEqual([
      200,
      "599",
    ]);
    const unknown = await send(
      workspace.app,
      "GET",
      "/api/v1/no-such-route",
      via(address),
    );
    refused(unknown, "not-found");
    expect(requestHeaders(unknown).remaining).toBe("598");
  });

  test("static files, the web app's pages, /healthz, /readyz and /.well-known carry no X-RateLimit-Requests headers and spend nothing", async () => {
    const workspace = await limitedWorkspace();
    const root = join(await mkdtemp(join(tmpdir(), "resolay-web-")), "dist");
    await mkdir(join(root, "assets"), { recursive: true });
    await writeFile(join(root, "index.html"), "<!doctype html>");
    await writeFile(join(root, "assets", "index-3f2a1b.js"), "export {};");
    const webApp = (await loadWebApp(join(root, "index.html"))) as WebApp;
    const app = appFor(workspace, { now: workspace.now, webApp });
    const before = await bucketLevels(workspace);
    for (const path of [
      "/",
      "/tasks/ENG-1",
      "/assets/index-3f2a1b.js",
      "/healthz",
      "/readyz",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource/mcp/readonly",
      "/.well-known/oauth-authorization-server",
    ]) {
      const sent = await app.request(path);
      expect([path, sent.status]).toEqual([path, 200]);
      expect([
        sent.headers.get("x-ratelimit-requests-limit"),
        sent.headers.get("x-ratelimit-requests-remaining"),
        sent.headers.get("x-ratelimit-requests-reset"),
      ]).toEqual([null, null, null]);
    }
    expect(await bucketLevels(workspace)).toEqual(before);
  });

  test(
    '/oauth/token counts against the address, and over the limit answers invalid_request "Rate limited" with 429, Retry-After and no-store',
    slow,
    async () => {
      const workspace = await limitedWorkspace();
      const address = "203.0.113.40";
      const bot = await addAgent(workspace, "bot");
      const request = () =>
        requestToken(workspace, bot, grant, proxy, {
          "x-forwarded-for": address,
        });
      await spendRequests(workspace, addressBucket(address), 599);
      const last = await request();
      expect([last.status, requestHeaders(last)]).toEqual([
        200,
        {
          limit: "600",
          remaining: "0",
          reset: String(startOfTheHour + hourMs),
        },
      ]);

      const over = await request();
      expect([over.status, over.body]).toEqual([
        429,
        { error: "invalid_request", error_description: "Rate limited" },
      ]);
      expect(over.headers.get("retry-after")).toBe("6");
      expect(over.headers.get("cache-control")).toBe("no-store");
      expect(requestHeaders(over)).toEqual({
        limit: "600",
        remaining: "0",
        reset: String(startOfTheHour + hourMs),
      });
    },
  );

  test(
    '/oauth/revoke counts against the address like /oauth/token, and over the limit answers invalid_request "Rate limited" with 429 and Retry-After',
    slow,
    async () => {
      const workspace = await limitedWorkspace();
      const address = "203.0.113.41";
      const bot = await addAgent(workspace, "bot");
      const revoke = () =>
        sendForm(
          workspace.app,
          "/oauth/revoke",
          { token: "rso_unknown" },
          {
            authorization: basicAuthorization(bot),
            "x-forwarded-for": address,
          },
          proxy,
        );
      await spendRequests(workspace, addressBucket(address), 599);
      const last = await revoke();
      expect([last.status, requestHeaders(last).remaining]).toEqual([200, "0"]);

      const over = await revoke();
      expect([over.status, over.body]).toEqual([
        429,
        { error: "invalid_request", error_description: "Rate limited" },
      ]);
      expect(over.headers.get("retry-after")).toBe("6");
      refused(await instanceFrom(workspace.app, address), "rate-limited");
    },
  );

  test(
    "/oauth/register counts against the address whether it carries no credential, a valid session, or a valid personal token, and each answers 429 rate-limited once the address is over",
    slow,
    async () => {
      const workspace = await limitedWorkspace();
      const app = appFor(workspace, {
        now: workspace.now,
        trustedProxies: parseTrustedProxies(proxy),
        oauthClientRegistration: true,
      });
      const address = "203.0.113.42";
      const ada = await personWithTwoTokens(workspace, "ada");
      const callers: Credentials[] = [
        { kind: "anonymous" },
        ada.session,
        ada.first,
      ];
      const register = (as: Credentials) =>
        send(app, "POST", "/oauth/register", {
          as,
          ...via(address),
          body: {
            client_name: "Test client",
            redirect_uris: ["http://127.0.0.1:33418/callback"],
          },
        });
      const admitted = [];
      for (const as of callers) {
        const sent = await register(as);
        admitted.push([sent.status, requestHeaders(sent).remaining]);
      }
      expect(admitted).toEqual([
        [201, "599"],
        [201, "598"],
        [201, "597"],
      ]);
      const levels = await bucketLevels(workspace);
      expect(levels).toContainEqual({ key: `ip:${address}/32`, level: 3 });
      expect(levels.map(({ key }) => key)).not.toContain(`actor:${ada.id}`);

      await spendRequests(workspace, addressBucket(address), 597);
      for (const as of callers) {
        const over = await register(as);
        refused(over, "rate-limited");
        expect(over.headers.get("retry-after")).toBe("6");
      }
      const { rows } = await workspace.pool.query(
        "SELECT count(*)::int AS count FROM oauth_client",
      );
      expect(rows).toEqual([{ count: 3 }]);
    },
  );

  test(
    "a burst of concurrent requests on one nearly full bucket never lets more through than the limit, and every refused one says 0 remaining and at least one second to wait",
    slow,
    async () => {
      const workspace = await limitedWorkspace();
      const bucket = actorBucket("00000000-0000-7000-8000-000000000001");
      await spendRequests(workspace, bucket, 2490);
      const db = database(workspace.pool);
      const burst = await Promise.all(
        Array.from({ length: 40 }, () =>
          spendRequest(db, bucket, workspace.now()),
        ),
      );
      expect(burst.filter((spend) => spend.allowed)).toHaveLength(10);
      const refusedOnes = burst.filter((spend) => !spend.allowed);
      expect(refusedOnes).toHaveLength(30);
      for (const spend of refusedOnes) {
        expect(spend).toMatchObject({ remaining: 0, retryAfterSeconds: 2 });
      }
      expect(await bucketLevels(workspace)).toContainEqual({
        key: bucket.key,
        level: 2500,
      });
    },
  );

  test("a request stamped earlier than the bucket's newest request does not move the bucket's clock back, so the time between them is not refilled twice, and its Reset and Retry-After count from the bucket's newest request", async () => {
    const workspace = await limitedWorkspace();
    const db = database(workspace.pool);
    const bucket = actorBucket("00000000-0000-7000-8000-000000000002");
    const earlier = workspace.now();
    workspace.advance(10_000);
    const later = workspace.now();
    const emptyAgainAt = later.getTime() + hourMs;
    await spendRequests(workspace, bucket, 2499);
    expect(await spendRequest(db, bucket, earlier)).toEqual({
      allowed: true,
      limit: 2500,
      remaining: 0,
      resetAt: emptyAgainAt,
    });
    expect(await spendRequest(db, bucket, earlier)).toEqual({
      allowed: false,
      limit: 2500,
      remaining: 0,
      resetAt: emptyAgainAt,
      retryAfterSeconds: 12,
    });
    expect(await spendRequest(db, bucket, later)).toEqual({
      allowed: false,
      limit: 2500,
      remaining: 0,
      resetAt: emptyAgainAt,
      retryAfterSeconds: 2,
    });
    const { rows } = await workspace.pool.query(
      "SELECT updated_at FROM rate_limit_bucket WHERE key = $1",
      [bucket.key],
    );
    expect(rows).toEqual([{ updated_at: later }]);
  });

  test("Retry-After is the whole seconds until one request fits, not a second more at an exact second: a full bucket of 600 says 5 after 1 s, 2 after 4 s, 1 after 5 s and after 5.999 s, and lets a request through after 6 s", async () => {
    const workspace = await limitedWorkspace();
    const db = database(workspace.pool);
    const bucket = addressBucket("198.51.100.61");
    await spendRequests(workspace, bucket, 600);
    const spendAfter = (ms: number) =>
      spendRequest(db, bucket, new Date(startOfTheHour + ms));
    for (const [ms, retryAfterSeconds] of [
      [0, 6],
      [1000, 5],
      [4000, 2],
      [5000, 1],
      [5999, 1],
    ] as const) {
      expect([ms, await spendAfter(ms)]).toEqual([
        ms,
        {
          allowed: false,
          limit: 600,
          remaining: 0,
          resetAt: startOfTheHour + hourMs,
          retryAfterSeconds,
        },
      ]);
    }
    expect(await spendAfter(6000)).toMatchObject({
      allowed: true,
      remaining: 0,
      resetAt: startOfTheHour + 6000 + hourMs,
    });
  });

  test("refills of a fraction of a request add up without rounding a request away: after 598 of 600, requests 2 ms, 4 ms and 6,000 ms later all fit, and the next does not", async () => {
    const workspace = await limitedWorkspace();
    const db = database(workspace.pool);
    const bucket = addressBucket("198.51.100.60");
    await spendRequests(workspace, bucket, 598);
    const spendAfter = (ms: number) =>
      spendRequest(db, bucket, new Date(startOfTheHour + ms));
    expect(await spendAfter(2)).toMatchObject({ allowed: true, remaining: 1 });
    expect(await spendAfter(4)).toMatchObject({ allowed: true, remaining: 0 });
    expect(await spendAfter(6000)).toMatchObject({
      allowed: true,
      remaining: 0,
    });
    expect(await spendAfter(6000)).toMatchObject({
      allowed: false,
      remaining: 0,
      retryAfterSeconds: 6,
    });
  });

  test("a revoked token and an expired token get 401 and count against the address, not against the person", async () => {
    const workspace = await limitedWorkspace();
    const address = "198.51.100.70";
    const ada = await personWithTwoTokens(workspace, "ada");
    const bob = await personWithTwoTokens(workspace, "bob");
    await workspace.pool.query(
      "UPDATE api_token SET revoked_at = now() WHERE actor_id = $1",
      [ada.id],
    );
    await workspace.pool.query(
      "UPDATE api_token SET expires_at = now() - interval '1 minute' WHERE actor_id = $1",
      [bob.id],
    );
    const answers = [];
    for (const as of [ada.first, bob.first]) {
      const sent = await send(workspace.app, "GET", "/api/v1/me", {
        as,
        ...via(address),
      });
      refused(sent, "unauthenticated");
      answers.push(requestHeaders(sent));
    }
    expect(answers).toMatchObject([
      { limit: "600", remaining: "599" },
      { limit: "600", remaining: "598" },
    ]);
    expect(await bucketLevels(workspace)).toContainEqual({
      key: `ip:${address}/32`,
      level: 2,
    });
  });

  test("a request with a malformed Authorization header and a valid session cookie gets 401 and counts against the address, not exempt as a session", async () => {
    const workspace = await limitedWorkspace();
    const ada = await personWithTwoTokens(workspace, "ada");
    const sent = await send(workspace.app, "GET", "/api/v1/me", {
      as: ada.session,
      ...via("198.51.100.71"),
      headers: {
        ...via("198.51.100.71").headers,
        authorization: "Bearer",
      },
    });
    refused(sent, "unauthenticated");
    expect(requestHeaders(sent)).toMatchObject({
      limit: "600",
      remaining: "599",
    });
  });

  test("an IPv4 address and its IPv4-mapped IPv6 form share one bucket", async () => {
    const workspace = await limitedWorkspace();
    const from = (peer: string) =>
      send(workspace.app, "GET", "/api/v1/instance", { peer });
    expect(requestHeaders(await from("198.51.100.72")).remaining).toBe("599");
    expect(requestHeaders(await from("::ffff:198.51.100.72")).remaining).toBe(
      "598",
    );
    expect(requestHeaders(await from("::ffff:198.51.100.73")).remaining).toBe(
      "599",
    );
  });

  test("concurrent first requests for a bucket that does not exist yet all count", async () => {
    const workspace = await limitedWorkspace();
    const db = database(workspace.pool);
    const bucket = actorBucket("00000000-0000-7000-8000-000000000003");
    const burst = await Promise.all(
      Array.from({ length: 20 }, () =>
        spendRequest(db, bucket, workspace.now()),
      ),
    );
    expect(burst.every((spend) => spend.allowed)).toBe(true);
    expect(burst.map((spend) => spend.remaining).sort()).toEqual(
      Array.from({ length: 20 }, (_, n) => 2480 + n).sort(),
    );
    expect(await bucketLevels(workspace)).toContainEqual({
      key: bucket.key,
      level: 20,
    });
  });

  test.each([
    ["/API/v1/me", 404, "rate-limited"],
    ["/api/V1/me", 404, "rate-limited"],
    ["/api//v1/me", 404, "rate-limited"],
    ["//api/v1/me", 404, "rate-limited"],
    ["/api/v1//me", 404, "rate-limited"],
    ["/api/v1", 404, "rate-limited"],
    ["/%61pi/v1/me", 401, "rate-limited"],
    ["/oauth/no-such-route", 404, "rate-limited"],
    ["/OAuth/token/", 404, "rate-limited"],
    ["/Oauth/token", 404, "invalid_request"],
    ["/oauth//token", 404, "invalid_request"],
    ["/OAUTH/revoke", 404, "invalid_request"],
  ])(
    "a path that differs from a counted path only by letter case or repeated slashes, or is unknown under /oauth/ (%s), is counted: without the web app it answers %i with the headers, and 429 once the address is over, in the token endpoints' error shape only for /oauth/token and /oauth/revoke",
    async (path, admitted, refusal) => {
      const workspace = await limitedWorkspace();
      const address = "198.51.100.80";
      const request = () => getUnparsed(workspace.app, path, address);
      await spendRequests(workspace, addressBucket(address), 599);
      const last = await request();
      expect([last.status, requestHeaders(last)]).toMatchObject([
        admitted,
        { limit: "600", remaining: "0" },
      ]);
      const over = await request();
      expect(over.status).toBe(429);
      expect(over.headers.get("retry-after")).toBe("6");
      expect(await over.json()).toMatchObject(
        refusal === "rate-limited"
          ? { type: "urn:resolay:problem:rate-limited" }
          : { error: "invalid_request", error_description: "Rate limited" },
      );
    },
  );

  test.each(["/oauth", "/api", "/api/v2/tasks", "/apiv1/me", "/api/v10/me"])(
    "a path outside /api/v1 and /oauth/ (%s) is not counted",
    async (path) => {
      const workspace = await limitedWorkspace();
      const before = await bucketLevels(workspace);
      const sent = await getUnparsed(workspace.app, path, "198.51.100.81");
      expect(requestHeaders(sent)).toEqual(uncounted);
      expect(await bucketLevels(workspace)).toEqual(before);
    },
  );

  test("a valid session is not counted on a path that differs from a counted path by letter case or repeated slashes, nor on an unknown path under /oauth/", async () => {
    const workspace = await limitedWorkspace();
    const ada = await personWithTwoTokens(workspace, "ada");
    const before = await bucketLevels(workspace);
    for (const path of ["/API/v1/me", "/api//v1/me", "/oauth/no-such-route"]) {
      const sent = await getUnparsed(
        workspace.app,
        path,
        "198.51.100.82",
        ada.session,
      );
      expect(requestHeaders(sent)).toEqual(uncounted);
    }
    expect(await bucketLevels(workspace)).toEqual(before);
  });

  test("a request the Origin check refuses is counted against its address first: without a session it gets 403 with the headers, over the limit it gets 429, and with a valid session it gets 403 and spends nothing", async () => {
    const workspace = await limitedWorkspace();
    const address = "198.51.100.83";
    const ada = await personWithTwoTokens(workspace, "ada");
    const elsewhere = "https://elsewhere.example.test";
    const logout = (options: Parameters<typeof send>[3]) =>
      send(workspace.app, "POST", "/api/v1/auth/logout", {
        ...via(address),
        ...options,
      });

    const anonymous = await logout({ origin: elsewhere });
    refused(anonymous, "origin-mismatch");
    expect(requestHeaders(anonymous)).toMatchObject({
      limit: "600",
      remaining: "599",
    });

    const expiredCookie = await logout({
      origin: null,
      as: { kind: "session", sessionId: "0".repeat(43) },
    });
    refused(expiredCookie, "origin-mismatch");
    expect(requestHeaders(expiredCookie).remaining).toBe("598");

    const counted = await bucketLevels(workspace);
    const signedIn = await logout({ origin: elsewhere, as: ada.session });
    refused(signedIn, "origin-mismatch");
    expect(requestHeaders(signedIn)).toEqual(uncounted);
    expect(await bucketLevels(workspace)).toEqual(counted);

    await spendRequests(workspace, addressBucket(address), 598);
    refused(await logout({ origin: elsewhere }), "rate-limited");
  });

  test("a request the Origin check refuses does not renew the session: its expiry stays and no cookie is set, and the next request from the right origin renews it", async () => {
    const workspace = await limitedWorkspace();
    const ada = await personWithTwoTokens(workspace, "ada");
    await workspace.pool.query(
      "UPDATE web_session SET expires_at = now() + interval '1 day'",
    );
    const expiries = async () =>
      (
        await workspace.pool.query<{ expires_at: Date }>(
          "SELECT expires_at FROM web_session ORDER BY id_hash",
        )
      ).rows.map((row) => row.expires_at.getTime());
    const dueForRenewal = await expiries();

    const refusedForItsOrigin = await send(
      workspace.app,
      "POST",
      "/api/v1/auth/logout",
      { as: ada.session, origin: "https://elsewhere.example.test" },
    );
    refused(refusedForItsOrigin, "origin-mismatch");
    expect(refusedForItsOrigin.headers.get("set-cookie")).toBeNull();
    expect(await expiries()).toEqual(dueForRenewal);

    const fromTheApp = await me(workspace.app, ada.session);
    expect(fromTheApp.status).toBe(200);
    expect(fromTheApp.sessionId).not.toBeNull();
    const renewed = await expiries();
    expect(
      renewed.filter((expiry) => !dueForRenewal.includes(expiry)),
    ).toHaveLength(1);
  });

  test("a POST to a SAML assertion consumer route from another origin passes the Origin check, counts against the address, and gets 429 once the address is over", async () => {
    const workspace = await limitedWorkspace();
    const address = "198.51.100.84";
    const post = () =>
      send(workspace.app, "POST", "/api/v1/auth/saml/no-such-provider/acs", {
        ...via(address),
        origin: "https://idp.example.test",
      });
    const first = await post();
    expect(first.status).not.toBe(403);
    expect(requestHeaders(first)).toMatchObject({
      limit: "600",
      remaining: "599",
    });
    await spendRequests(workspace, addressBucket(address), 599);
    refused(await post(), "rate-limited");
  });

  test("a client whose address carries an IPv6 zone ID is counted by the address without the zone", async () => {
    const workspace = await limitedWorkspace();
    const linkLocal = await send(workspace.app, "GET", "/api/v1/instance", {
      peer: "fe80::1%eth0",
    });
    expect([linkLocal.status, requestHeaders(linkLocal).remaining]).toEqual([
      200,
      "599",
    ]);
    expect(await bucketLevels(workspace)).toContainEqual({
      key: "ip:fe80::/64",
      level: 1,
    });
  });
});

describe("rate limit buckets in the database", () => {
  async function migrated() {
    const testDatabase = await createDatabase();
    return { ...testDatabase, db: database(testDatabase.pool) };
  }

  const minutesIn = (minutes: number) =>
    new Date(startOfTheHour + minutes * 60_000);

  test("a bucket is pruned once it is untouched for an hour and five minutes, the margin for replicas whose clocks differ, and not a millisecond sooner", async () => {
    const { pool, db } = await migrated();
    await spendRequest(db, actorBucket("idle"), minutesIn(0));
    const oneMillisecondShort = new Date(minutesIn(65).getTime() - 1);
    expect(await pruneIdleBuckets(db, minutesIn(61))).toBe(0);
    expect(await pruneIdleBuckets(db, oneMillisecondShort)).toBe(0);
    expect(await bucketLevels({ pool })).toEqual([
      { key: "actor:idle", level: 1 },
    ]);
    expect(await pruneIdleBuckets(db, minutesIn(65))).toBe(1);
    expect(await bucketLevels({ pool })).toEqual([]);
  });

  test("the bucket of chat test messages is pruned like the others", async () => {
    const { pool, db } = await migrated();
    await spendRequest(db, chatTestBucket("idle"), minutesIn(0));
    await spendRequest(db, chatTestBucket("recent"), minutesIn(2));
    expect(await pruneIdleBuckets(db, minutesIn(66))).toBe(1);
    expect(await bucketLevels({ pool })).toEqual([
      { key: "chat-test:recent", level: 1 },
    ]);
  });

  test("pruning removes the idle buckets by the server's clock, not the database's, and keeps newer ones, before a workspace exists too", async () => {
    const { pool, db } = await migrated();
    await spendRequest(db, actorBucket("idle"), minutesIn(0));
    await spendRequest(db, addressBucket("198.51.100.7"), minutesIn(0));
    await spendRequest(db, actorBucket("recent"), minutesIn(2));
    expect(await pruneIdleBuckets(db, minutesIn(64))).toBe(0);
    expect(await pruneIdleBuckets(db, minutesIn(66))).toBe(2);
    expect(await bucketLevels({ pool })).toEqual([
      { key: "actor:recent", level: 1 },
    ]);
  });

  test("one pruning pass deletes at most its batch of idle buckets, and the passes after it delete the rest", async () => {
    const { pool, db } = await migrated();
    for (const idle of ["a", "b", "c", "d", "e"]) {
      await spendRequest(db, actorBucket(idle), minutesIn(0));
    }
    await spendRequest(db, actorBucket("recent"), minutesIn(60));
    const later = minutesIn(66);
    expect(await pruneIdleBuckets(db, later, 2)).toBe(2);
    expect(await bucketLevels({ pool })).toHaveLength(4);
    expect(await pruneIdleBuckets(db, later, 2)).toBe(2);
    expect(await pruneIdleBuckets(db, later, 2)).toBe(1);
    expect(await pruneIdleBuckets(db, later, 2)).toBe(0);
    expect(await bucketLevels({ pool })).toEqual([
      { key: "actor:recent", level: 1 },
    ]);
  });

  test("a process that serves the API prunes idle buckets on its own timer, batch after batch, with no dispatcher running", async () => {
    const { pool, db } = await migrated();
    for (const idle of ["a", "b", "c", "d", "e"]) {
      await spendRequest(db, actorBucket(idle), minutesIn(0));
    }
    await spendRequest(db, actorBucket("recent"), minutesIn(60));
    const stop = startPruningIdleBuckets(db, () => minutesIn(66), {
      intervalMs: 20,
      batch: 2,
    });
    onTestFinished(stop);
    await expect
      .poll(() => bucketLevels({ pool }), { timeout: 10_000 })
      .toEqual([{ key: "actor:recent", level: 1 }]);
  });

  test("the bucket table is unlogged and refuses a negative level", async () => {
    const { pool } = await migrated();
    const { rows } = await pool.query(
      "SELECT relpersistence FROM pg_class WHERE relname = 'rate_limit_bucket'",
    );
    expect(rows).toEqual([{ relpersistence: "u" }]);
    await expect(
      pool.query(
        "INSERT INTO rate_limit_bucket (key, level, updated_at) VALUES ('actor:x', -1, now())",
      ),
    ).rejects.toMatchObject({
      constraint: "rate_limit_bucket_level_not_negative",
    });
  });
});
