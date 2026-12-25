import { generateKeyPairSync } from "node:crypto";
import { inspect } from "node:util";
import {
  describe,
  expect,
  expectTypeOf,
  onTestFinished,
  test,
  vi,
} from "vitest";
import { parseEgressAllow } from "../src/events/egress.ts";
import {
  type GitHubAnswer,
  type GitHubRequest,
  githubClient,
} from "../src/github/client.ts";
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

function turn() {
  return new Promise((resolve) => setImmediate(resolve));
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

  test.each([401, 403, 404, 422])(
    "a token request that GitHub refuses with %i is reported as such with its status, and the next request asks again",
    async (status) => {
      const { github, client } = await connected();
      const issuing = github.tokenAnswer;
      github.tokenAnswer = () => ({ status, body: { message: "Not Found" } });

      expect(await client(repository, pull)).toEqual({
        kind: "token-refused",
        status,
      });
      github.tokenAnswer = issuing;
      expect(await client(repository, pull)).toMatchObject(ok);
      expect(github.tokenRequests()).toHaveLength(2);
    },
  );

  test("each repository has a token of its own", async () => {
    const { github, client } = await connected();
    const api = { ...repository, repositoryId: 43 };

    expect(await client(repository, pull)).toMatchObject(ok);
    expect(
      await client(api, { path: "/repos/acme/api/pulls/9" }),
    ).toMatchObject(ok);

    expect(
      github.requests
        .filter(({ method }) => method === "GET")
        .map(({ path, grant }) => ({ path, grant })),
    ).toMatchObject([
      { path: pull.path, grant: { repository_ids: [42] } },
      { path: "/repos/acme/api/pulls/9", grant: { repository_ids: [43] } },
    ]);
  });

  test("a late refusal of an earlier token does not remove the token that replaced it", async () => {
    const { clock, github, client } = await connected();
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    github.answer = async ({ path }) => {
      if (path === pull.path) return { status: 200, body: {} };
      arrived.resolve();
      await release.promise;
      return { status: 401, body: { message: "Bad credentials" } };
    };

    const slow = client(repository, { path: "/repos/acme/web/pulls/1" });
    await arrived.promise;
    clock.now = start + 55 * minute;
    expect(await client(repository, pull)).toMatchObject(ok);
    release.resolve();
    expect(await slow).toMatchObject({ kind: "answered", status: 401 });

    expect(await client(repository, pull)).toMatchObject(ok);
    expect(github.tokenRequests()).toHaveLength(2);
  });

  test("ended tokens, passed waits and refused token requests are not kept", async () => {
    const { clock, github, client } = await connected();
    for (const repositoryId of [1, 2, 3]) {
      expect(await client({ ...repository, repositoryId }, pull)).toMatchObject(
        ok,
      );
    }
    github.answer = () => ({ status: 403, headers: { "retry-after": "30" } });
    await client({ ...repository, installationId: 8 }, pull);
    expect(client.kept()).toBe(5);

    github.answer = () => ({ status: 200, body: {} });
    clock.now = start + 55 * minute;
    expect(
      await client({ ...repository, repositoryId: 4 }, pull),
    ).toMatchObject(ok);
    expect(client.kept()).toBe(1);

    github.tokenAnswer = () => ({ status: 404 });
    expect(
      await client({ ...repository, repositoryId: 5 }, pull),
    ).toMatchObject({ kind: "token-refused" });
    expect(client.kept()).toBe(1);
  });

  test("a caller names a path and an ETag, and can neither choose the method nor send a body", async () => {
    const { github, client } = await connected();
    const more = { ...pull, method: "DELETE", body: { title: "" }, post: {} };
    expectTypeOf<GitHubRequest>().toEqualTypeOf<{
      path: string;
      etag?: string | null;
    }>();

    expect(await client(repository, more)).toMatchObject(ok);
    expect(await client(asApp, { ...more, path: "/app" })).toMatchObject(ok);
    expect(
      github.requests
        .filter(({ path }) => path === pull.path || path === "/app")
        .map(({ method, body }) => ({ method, body })),
    ).toEqual([
      { method: "GET", body: null },
      { method: "GET", body: null },
    ]);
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

  test.each([
    { form: "two slashes and a host", path: "//OTHER/repos/acme/web" },
    { form: "a backslash and a host", path: "/\\OTHER/repos/acme/web" },
    { form: "two backslashes and a host", path: "\\\\OTHER/repos/acme/web" },
    { form: "a full URL", path: "http://OTHER/repos/acme/web" },
    { form: "the API's address before an @", path: "//API@OTHER/repos/acme" },
    { form: "a name before the API's address", path: "//name@API/repos/acme" },
    { form: "the API's own full URL", path: "http://API/repos/acme/web" },
    { form: "a step up", path: "/repos/acme/web/../../../app" },
    { form: "no slash at its start", path: "repos/acme/web" },
  ])(
    "a path with $form is refused before anything is sent",
    async ({ path }) => {
      const { github, client } = await connected();
      const elsewhere = await connected();
      const written = path
        .replace("OTHER", new URL(elsewhere.github.url).host)
        .replace("API", new URL(github.url).host);
      const refused = { kind: "failed", error: "address-refused" };

      expect(await client(repository, { path: written })).toEqual(refused);
      expect(await client(asApp, { path: written })).toEqual(refused);
      expect(github.requests).toEqual([]);
      expect(elsewhere.github.requests).toEqual([]);
    },
  );

  test("an encoded slash stays in the path as written and reaches no other address", async () => {
    const { github, client } = await connected();
    const elsewhere = await connected();
    const other = new URL(elsewhere.github.url).host;
    const path = `/%2F${other}/repos/acme%2Fweb/pulls/128`;

    expect(await client(repository, { path })).toMatchObject(ok);
    expect(github.requests.at(-1)?.path).toBe(path);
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
    await turn();
    expect(await Promise.race([reading, "still waiting"])).toBe(
      "still waiting",
    );

    vi.advanceTimersByTime(1);
    expect(await reading).toEqual({ kind: "failed", error: "timeout" });
  });

  test("an answer that stops while its body is read fails after ten seconds", async () => {
    const { github, client } = await connected();
    const begun = Promise.withResolvers<void>();
    github.answer = () => ({
      status: 200,
      write: (response) => response.write('{"title":', () => begun.resolve()),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const reading = client(repository, pull);
    await begun.promise;
    await turn();
    await turn();
    vi.advanceTimersByTime(10_000);

    expect(await reading).toEqual({ kind: "failed", error: "timeout" });
  });

  test("once half of an installation's hourly limit is used, its requests for one repository wait for the reset, and its list and the app's own requests still leave", async () => {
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
    expect(github.requests).toHaveLength(sent);
    expect(await client(list, repositories)).toMatchObject(ok);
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
      rule: "a refusal whose message names a secondary rate limit holds requests back for one minute, with requests left and no wait named",
      status: 403,
      headers: rate(4000, start + 10 * minute),
      message: "You have exceeded a secondary rate limit. Please wait.",
      wait: minute,
    },
    {
      rule: "a reset later than the named wait counts",
      status: 403,
      headers: { "retry-after": "30", ...rate(0, start + 10 * minute) },
      wait: 10 * minute,
    },
    {
      rule: "a named wait later than the reset counts",
      status: 429,
      headers: { "retry-after": "600", ...rate(0, start + minute) },
      wait: 10 * minute,
    },
    {
      rule: "no request left counts without a limit header",
      status: 403,
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String((start + 10 * minute) / 1000),
      },
      wait: 10 * minute,
    },
    {
      rule: "a named wait that is no finite number counts as missing, and the reset counts",
      status: 403,
      headers: {
        "retry-after": "9".repeat(400),
        ...rate(0, start + 3 * minute),
      },
      wait: 3 * minute,
    },
    {
      rule: "a named wait beyond the last date counts as missing, and the reset counts",
      status: 403,
      headers: {
        "retry-after": "9".repeat(15),
        ...rate(0, start + 5 * minute),
      },
      wait: 5 * minute,
    },
    {
      rule: "a reset that is no finite number counts as missing, and half of the limit used waits one minute",
      status: 200,
      headers: { ...rate(2500, start), "x-ratelimit-reset": "Infinity" },
      wait: minute,
      passedOn: true,
    },
    {
      rule: "an answer that names a wait is passed on, and later requests are held back for that long",
      status: 503,
      headers: { "retry-after": "120" },
      wait: 2 * minute,
      passedOn: true,
    },
  ])(
    "$rule",
    async ({ status, headers, wait, message = "Wait.", passedOn = false }) => {
      const { clock, github, client } = await connected();
      const waiting = { kind: "limited", until: new Date(start + wait) };
      github.answer = () => ({ status, headers, body: { message } });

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
    },
  );

  test.each([
    {
      rule: "a refusal that is no rate limit",
      status: 403,
      headers: rate(4000, start + 10 * minute),
    },
    {
      rule: "a refusal with a named wait that is no finite number",
      status: 403,
      headers: { "retry-after": "9".repeat(400) },
    },
    {
      rule: "an answer with an empty number of requests left",
      status: 200,
      headers: { ...rate(0, start + 10 * minute), "x-ratelimit-remaining": "" },
    },
    {
      rule: "an answer with a number of requests left that is no number",
      status: 200,
      headers: {
        ...rate(0, start + 10 * minute),
        "x-ratelimit-remaining": "none",
      },
    },
    {
      rule: "an answer with a limit that is no finite number",
      status: 200,
      headers: {
        ...rate(100, start + 10 * minute),
        "x-ratelimit-limit": "Infinity",
      },
    },
  ])(
    "$rule is passed on and holds nothing back",
    async ({ status, headers }) => {
      const { github, client } = await connected();
      const body = { message: "Resource not accessible by integration" };
      github.answer = () => ({ status, headers, body });

      expect(await client(repository, pull)).toMatchObject({
        kind: "answered",
        status,
        body,
      });
      github.answer = () => ({ status: 200, body: {} });
      expect(await client(repository, pull)).toMatchObject(ok);
    },
  );

  test("a wait of the app holds back its own requests and its token requests, and no request that has a token", async () => {
    const { clock, github, client } = await connected();
    expect(await client(repository, pull)).toMatchObject(ok);
    github.answer = ({ path }) =>
      path === "/app"
        ? { status: 403, headers: { "retry-after": "30" } }
        : { status: 200, body: {} };
    const waiting = { kind: "limited", until: new Date(start + 30_000) };

    expect(await client(asApp, { path: "/app" })).toEqual(waiting);
    const sent = github.requests.length;
    expect(await client(asApp, { path: "/app" })).toEqual(waiting);
    expect(await client(list, repositories)).toEqual(waiting);
    expect(github.requests).toHaveLength(sent);
    expect(await client(repository, pull)).toMatchObject(ok);

    clock.now = start + 30_000;
    expect(await client(list, repositories)).toMatchObject(ok);
  });

  test("a wait of one installation holds back no other installation", async () => {
    const { github, client } = await connected();
    const elsewhere = { ...repository, installationId: 8 };
    github.answer = () => ({ status: 403, headers: { "retry-after": "600" } });
    expect(await client(repository, pull)).toMatchObject({ kind: "limited" });
    github.answer = () => ({ status: 200, body: {} });

    expect(await client(elsewhere, pull)).toMatchObject(ok);
    expect(await client(repository, pull)).toMatchObject({ kind: "limited" });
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
