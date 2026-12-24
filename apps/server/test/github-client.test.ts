import { generateKeyPairSync } from "node:crypto";
import { inspect } from "node:util";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { parseEgressAllow } from "../src/events/egress.ts";
import { type GitHubAnswer, githubClient } from "../src/github/client.ts";
import { startFakeGitHub } from "./fake-github.ts";

const clientId = "Iv23liFakeClientId";
const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const app = { clientId, privateKey };
const loopback = parseEgressAllow("127.0.0.1");
const start = Date.parse("2027-01-08T09:00:00Z");
const minute = 60_000;

const asApp = { kind: "app" } as const;
const repository = {
  kind: "repository",
  installationId: 7,
  repositoryId: 42,
} as const;
const list = { kind: "list", installationId: 7 } as const;
const pull = { path: "/repos/acme/web/pulls/128" };
const repositories = { path: "/installation/repositories" };
const ok = { kind: "answered", status: 200 };

async function connected(key = privateKey) {
  const clock = { now: start };
  const now = () => clock.now;
  const github = await startFakeGitHub({ clientId, publicKey, now });
  const client = githubClient({ clientId, privateKey: key }, loopback, {
    apiUrl: github.url,
    now,
  });
  return { clock, github, client };
}

function rate(remaining: number, reset: number) {
  return {
    "x-ratelimit-limit": "5000",
    "x-ratelimit-remaining": String(remaining),
    "x-ratelimit-reset": String(reset / 1000),
  };
}

describe("the GitHub client", () => {
  test("a request as the app is signed with the app's key, names the app, and is valid for at most ten minutes", async () => {
    const { github, client } = await connected();
    const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const other = await connected(stranger.privateKey);

    expect(await client(asApp, { path: "/app" })).toMatchObject(ok);
    expect(github.requests.map(({ grant }) => grant)).toEqual(["app"]);
    expect(await other.client(asApp, { path: "/app" })).toMatchObject({
      kind: "answered",
      status: 401,
    });
  });

  test("a repository token is limited to that repository and to four read permissions, and the list token to metadata", async () => {
    const { github, client } = await connected();
    const forOneRepository = {
      repository_ids: [42],
      permissions: {
        metadata: "read",
        pull_requests: "read",
        checks: "read",
        statuses: "read",
      },
    };
    const forTheList = { permissions: { metadata: "read" } };

    expect(await client(repository, pull)).toMatchObject(ok);
    expect(await client(list, repositories)).toMatchObject(ok);

    expect(github.tokenRequests()).toEqual([
      { path: "/app/installations/7/access_tokens", body: forOneRepository },
      { path: "/app/installations/7/access_tokens", body: forTheList },
    ]);
    expect(
      github.requests
        .filter(({ method }) => method === "GET")
        .map(({ path, grant }) => ({ path, grant })),
    ).toEqual([
      { path: pull.path, grant: forOneRepository },
      { path: repositories.path, grant: forTheList },
    ]);
  });

  test("a token is used until five minutes before it ends, and then replaced by a new one", async () => {
    const { clock, github, client } = await connected();

    expect(await client(repository, pull)).toMatchObject(ok);
    clock.now = start + 55 * minute - 1;
    expect(await client(repository, pull)).toMatchObject(ok);
    expect(github.tokenRequests()).toHaveLength(1);

    clock.now = start + 55 * minute;
    expect(await client(repository, pull)).toMatchObject(ok);
    expect(github.tokenRequests()).toHaveLength(2);
    const credentials = github.requests.map(({ credential }) => credential);
    expect(new Set(credentials).size).toBe(4);
  });

  test("requests that start at the same time share one token request, also when the token is replaced", async () => {
    const { clock, github, client } = await connected();
    const three = () =>
      Promise.all([pull, pull, pull].map((read) => client(repository, read)));

    expect(await three()).toMatchObject([ok, ok, ok]);
    expect(github.tokenRequests()).toHaveLength(1);

    clock.now = start + 56 * minute;
    expect(await three()).toMatchObject([ok, ok, ok]);
    expect(github.tokenRequests()).toHaveLength(2);
  });

  test("a token that GitHub no longer accepts is replaced on the next request", async () => {
    const { github, client } = await connected();
    expect(await client(repository, pull)).toMatchObject(ok);
    github.revokeTokens();

    expect(await client(repository, pull)).toMatchObject({
      kind: "answered",
      status: 401,
    });
    expect(await client(repository, pull)).toMatchObject(ok);
    expect(github.tokenRequests()).toHaveLength(2);
  });

  test("a refusal to issue a token is the answer, and the next request asks again", async () => {
    const { github, client } = await connected();
    const issuing = github.tokenAnswer;
    github.tokenAnswer = () => ({
      status: 404,
      body: { message: "Not Found" },
    });

    expect(await client(repository, pull)).toEqual({
      kind: "answered",
      status: 404,
      etag: null,
      body: { message: "Not Found" },
    });
    github.tokenAnswer = issuing;
    expect(await client(repository, pull)).toMatchObject(ok);
  });

  test("a redirect is reported and not followed", async () => {
    const { github, client } = await connected();
    const elsewhere = await connected();
    github.answer = () => ({
      status: 301,
      headers: { location: `${elsewhere.github.url}/repositories/42/pulls/1` },
    });

    expect(await client(repository, pull)).toEqual({ kind: "redirected" });
    expect(elsewhere.github.requests).toEqual([]);
  });

  test("a path that names another address is refused before anything is sent", async () => {
    const { github, client } = await connected();
    const elsewhere = await connected();
    const path = `//${new URL(elsewhere.github.url).host}/repos/acme/web`;

    expect(await client(repository, { path })).toEqual({
      kind: "failed",
      error: "address-refused",
    });
    expect(await client(asApp, { path })).toEqual({
      kind: "failed",
      error: "address-refused",
    });
    expect(github.requests).toEqual([]);
    expect(elsewhere.github.requests).toEqual([]);
  });

  test("the outbound address rule decides whether a request leaves", async () => {
    const { github } = await connected();
    const client = githubClient(app, parseEgressAllow(undefined), {
      apiUrl: github.url,
    });

    expect(await client(asApp, { path: "/app" })).toEqual({
      kind: "failed",
      error: "egress-blocked",
    });
    expect(github.requests).toEqual([]);
  });

  test("a stored ETag is sent, an unchanged answer says so, and a changed answer carries its new ETag", async () => {
    const { github, client } = await connected();
    github.answer = ({ headers }) =>
      headers["if-none-match"] === 'W/"second"'
        ? { status: 304, headers: { etag: 'W/"second"' } }
        : {
            status: 200,
            headers: { etag: 'W/"second"' },
            body: { title: "Export tasks as CSV" },
          };

    expect(await client(repository, { ...pull, etag: 'W/"first"' })).toEqual({
      kind: "answered",
      status: 200,
      etag: 'W/"second"',
      body: { title: "Export tasks as CSV" },
    });
    expect(await client(repository, { ...pull, etag: 'W/"second"' })).toEqual({
      kind: "unchanged",
    });
    expect(await client(repository, { ...pull, etag: null })).toMatchObject(ok);
    expect(
      github.requests
        .filter(({ method }) => method === "GET")
        .map(({ headers }) => headers["if-none-match"]),
    ).toEqual(['W/"first"', 'W/"second"', undefined]);
  });

  test.each([
    { rule: "an answer of exactly 4 MiB is read", extra: 0 },
    { rule: "an answer one byte over 4 MiB is refused", extra: 1 },
  ])("$rule", async ({ extra }) => {
    const { github, client } = await connected();
    const empty = Buffer.byteLength(JSON.stringify({ padding: "" }));
    const padding = "x".repeat(4 * 1024 * 1024 - empty + extra);
    github.answer = () => ({ status: 200, body: { padding } });

    expect(await client(repository, pull)).toMatchObject(
      extra === 0
        ? { ...ok, body: { padding } }
        : { kind: "failed", error: "response-too-large" },
    );
  });

  test("a request that GitHub does not answer within ten seconds fails", async () => {
    const { github, client } = await connected();
    const arrived = Promise.withResolvers<void>();
    github.answer = () => {
      arrived.resolve();
      return new Promise(() => {});
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const reading = client(repository, pull);
    await arrived.promise;
    vi.advanceTimersByTime(10_000 - 1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await Promise.race([reading, "still waiting"])).toBe(
      "still waiting",
    );

    vi.advanceTimersByTime(1);
    expect(await reading).toEqual({ kind: "failed", error: "timeout" });
  });

  test("once half of an installation's hourly limit is used, its requests wait for the reset, and the app's own requests still leave", async () => {
    const { clock, github, client } = await connected();
    const reset = start + 20 * minute;
    let remaining = 2502;
    github.answer = ({ path }) => {
      if (path === "/app") return { status: 200, body: {} };
      remaining -= 1;
      return { status: 200, headers: rate(remaining, reset), body: {} };
    };

    expect(await client(repository, pull)).toMatchObject(ok);
    expect(await client(repository, pull)).toMatchObject(ok);
    const sent = github.requests.length;
    const waiting = { kind: "limited", until: new Date(reset) };
    expect(await client(repository, pull)).toEqual(waiting);
    expect(await client(list, repositories)).toEqual(waiting);
    expect(github.requests).toHaveLength(sent);
    expect(await client(asApp, { path: "/app" })).toMatchObject(ok);

    clock.now = reset - 1;
    expect(await client(repository, pull)).toEqual(waiting);
    remaining = 5000;
    clock.now = reset;
    expect(await client(repository, pull)).toMatchObject(ok);
    expect(await client(repository, pull)).toMatchObject(ok);
  });

  test.each([
    {
      rule: "a refusal that names a wait in seconds holds requests back for that long",
      status: 403,
      headers: { "retry-after": "30" },
      wait: 30_000,
    },
    {
      rule: "a refusal with no request left holds requests back until the reset",
      status: 429,
      headers: rate(0, start + 10 * minute),
      wait: 10 * minute,
    },
    {
      rule: "a refusal with no request left and a reset in the past holds requests back for one minute",
      status: 403,
      headers: rate(0, start - 5 * minute),
      wait: minute,
    },
    {
      rule: "a refusal for too many requests that names no wait holds requests back for one minute",
      status: 429,
      headers: {},
      wait: minute,
    },
    {
      rule: "an answer that names a wait is passed on, and later requests are held back for that long",
      status: 503,
      headers: { "retry-after": "120" },
      wait: 2 * minute,
      passedOn: true,
    },
  ])("$rule", async ({ status, headers, wait, passedOn = false }) => {
    const { clock, github, client } = await connected();
    const waiting = { kind: "limited", until: new Date(start + wait) };
    github.answer = () => ({ status, headers, body: { message: "Wait." } });

    expect(await client(repository, pull)).toMatchObject(
      passedOn ? { kind: "answered", status } : waiting,
    );
    github.answer = () => ({ status: 200, body: {} });
    const sent = github.requests.length;
    clock.now = start + wait - 1;
    expect(await client(repository, pull)).toEqual(waiting);
    expect(github.requests).toHaveLength(sent);

    clock.now = start + wait;
    expect(await client(repository, pull)).toMatchObject(ok);
  });

  test("a refusal that is no rate limit is passed on and holds nothing back", async () => {
    const { github, client } = await connected();
    const refusal = {
      status: 403,
      headers: rate(4000, start + 10 * minute),
      body: { message: "Resource not accessible by integration" },
    };
    github.answer = () => refusal;

    expect(await client(repository, pull)).toMatchObject({
      kind: "answered",
      status: 403,
      body: refusal.body,
    });
    github.answer = () => ({ status: 200, body: {} });
    expect(await client(repository, pull)).toMatchObject(ok);
  });

  test("an answer that arrives late does not shorten a longer wait", async () => {
    const { clock, github, client } = await connected();
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    github.answer = async ({ path }) => {
      if (path === pull.path) {
        return { status: 403, headers: { "retry-after": "600" } };
      }
      arrived.resolve();
      await release.promise;
      return { status: 200, headers: rate(2000, start + minute), body: {} };
    };

    const slow = client(list, repositories);
    await arrived.promise;
    expect(await client(repository, pull)).toMatchObject({ kind: "limited" });
    release.resolve();
    expect(await slow).toMatchObject(ok);

    clock.now = start + 10 * minute - 1;
    expect(await client(repository, pull)).toEqual({
      kind: "limited",
      until: new Date(start + 10 * minute),
    });
  });

  test("no key and no token is in an answer, in the client, or in what the process writes", async () => {
    const written: unknown[] = [];
    for (const stream of [process.stdout, process.stderr]) {
      const spy = vi.spyOn(stream, "write").mockImplementation((chunk) => {
        written.push(String(chunk));
        return true;
      });
      onTestFinished(() => spy.mockRestore());
    }
    const { clock, github, client } = await connected();
    const blocked = githubClient(app, parseEgressAllow(undefined), {
      apiUrl: github.url,
    });
    const answers: GitHubAnswer[] = [
      await client(asApp, { path: "/app" }),
      await client(repository, pull),
      await blocked(repository, pull),
    ];
    github.revokeTokens();
    answers.push(await client(repository, pull));
    const issuing = github.tokenAnswer;
    for (const body of [
      { token: "ghs_withoutAnEnd" },
      { token: "ghs_withABrokenEnd", expires_at: "soon" },
    ]) {
      github.tokenAnswer = () => ({ status: 201, body });
      answers.push(await client(repository, pull));
    }
    github.tokenAnswer = issuing;
    github.answer = () => ({ status: 403, headers: { "retry-after": "60" } });
    answers.push(await client(repository, pull));
    clock.now += minute;
    github.answer = () => ({ status: 302, headers: { location: "/app" } });
    answers.push(await client(repository, pull));

    const jwk = privateKey.export({ format: "jwk" });
    const secrets = [
      ...github.requests.map(({ credential }) => credential),
      ...github.requests.map(({ credential }) => credential.split(".").at(-1)),
      "ghs_withoutAnEnd",
      "ghs_withABrokenEnd",
      ...[jwk.d, jwk.p, jwk.q, jwk.dp, jwk.dq, jwk.qi],
      privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
      privateKey.export({ format: "der", type: "pkcs1" }).toString("base64"),
    ];
    const visible = [
      inspect({ answers, client, app }, { depth: 9, showHidden: true }),
      JSON.stringify({ answers, client, app }),
      ...written,
    ].join("\n");

    expect(answers.map(({ kind }) => kind)).toEqual([
      "answered",
      "answered",
      "failed",
      "answered",
      "failed",
      "failed",
      "limited",
      "redirected",
    ]);
    expect(new Set(secrets).size).toBeGreaterThan(10);
    expect(
      secrets.filter((secret) => visible.includes(String(secret))),
    ).toEqual([]);
  });
});
