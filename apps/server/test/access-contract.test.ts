import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { serve } from "@hono/node-server";
import {
  authenticated,
  openApiDocument,
  page,
  problemType,
  type Scope,
  sessionCookieName,
  sessionOnly,
  WebhookSubscription,
  WebhookWithSecret,
} from "@resolay/schema";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  type Access,
  accessContract,
  accessRoutes,
  accessViolations,
  accessWorkspace,
  administrativePathScope,
  adminRoutes,
  excludedOperations,
  type Observation,
  type OperationId,
  type ProbeKind,
  stubAccessDns,
  validBodies,
  webhookKeyReach,
} from "./access-contract.ts";
import { type Credentials, publicUrl, send } from "./client.ts";
import {
  type FakeOidcProvider,
  startFakeOidcProvider,
} from "./fake-oidc-provider.ts";
import {
  addAgent,
  addUser,
  createProject,
  personalToken,
  setUpWorkspace,
} from "./fixtures.ts";
import { loopbackTls } from "./loopback-tls.ts";
import { addOlderWebhook } from "./older-webhooks.ts";
import { startReceiver } from "./receiver.ts";

test("the access contract matches the OpenAPI security and accounts for every published operation", () => {
  const paths = openApiDocument().paths;
  const restOperations = new Set<string>();
  for (const route of accessRoutes) {
    const access = accessContract[route.operationId];
    const call = `${route.method} ${route.path}`;
    const operation = paths?.[route.path]?.[route.method];
    const security =
      access.credentials === "none"
        ? undefined
        : access.credentials === "session"
          ? sessionOnly
          : authenticated;
    expect(access.operation).toBe(call);
    expect(operation?.operationId, call).toBe(route.operationId);
    expect(operation?.security, call).toEqual(security);
    expect("security" in route ? route.security : undefined, call).toEqual(
      security,
    );
    restOperations.add(call);
  }

  expect(restOperations.size).toBe(accessRoutes.length);
  expect(accessRoutes).toHaveLength(Object.keys(accessContract).length);
  const documented = Object.entries(paths ?? {}).flatMap(([path, item]) =>
    (
      [
        "get",
        "put",
        "post",
        "delete",
        "options",
        "head",
        "patch",
        "trace",
      ] as const
    )
      .filter((method) => item[method] !== undefined)
      .map((method) => `${method} ${path}`),
  );
  expect(documented.filter((call) => !restOperations.has(call)).sort()).toEqual(
    Object.keys(excludedOperations).sort(),
  );
});

const scopedRoute = {
  credentials: "any",
  scope: "read",
  actor: "any",
} satisfies Access;
const sessionRoute = {
  ...scopedRoute,
  credentials: "session",
} satisfies Access;

function administrativeScopeViolations(
  route: { operationId: string; method: string; path: string },
  scope: Scope | null,
): string[] {
  const expected = administrativePathScope(route);
  return expected && scope !== expected
    ? [`${route.operationId}: declared scope ${scope}, expected ${expected}`]
    : [];
}

test("administrative paths declare the required scope and the boundary covers every administrative path or scope", () => {
  expect(
    accessRoutes.flatMap((route) =>
      administrativeScopeViolations(
        route,
        accessContract[route.operationId].scope,
      ),
    ),
  ).toEqual([]);

  const administrativePaths = accessRoutes
    .filter((route) => administrativePathScope(route) !== undefined)
    .map((route) => route.operationId);
  const administrativeScopes = accessRoutes
    .filter(({ operationId }) => {
      const { scope } = accessContract[operationId];
      return scope === "admin" || scope === "webhooks:manage";
    })
    .map((route) => route.operationId);
  const expected = [
    ...new Set([...administrativePaths, ...administrativeScopes]),
  ];
  expect(adminRoutes.map((route) => route.operationId).sort()).toEqual(
    expected.sort(),
  );
});

test("the checker reports an administrative path declared with read scope", () => {
  const route = {
    operationId: "getAdminReport",
    method: "get",
    path: "/api/v1/admin/report",
  };
  expect(administrativeScopeViolations(route, "read")).toEqual([
    "getAdminReport: declared scope read, expected admin",
  ]);
});

test("the checker reports a 404 for a public route that should succeed", () => {
  const missingRoute: Observation = { caller: "anonymous", status: 404 };
  expect(accessViolations(accessContract.getLiveness, missingRoute)).toEqual([
    "anonymous: got 404, expected 200",
  ]);
});

test("the checker requires the declared problem type when a public fixture expects 404", () => {
  expect(
    accessViolations(accessContract.completeSetup, {
      caller: "anonymous",
      status: 404,
    }),
  ).toEqual(["anonymous: got 404, expected 404 not-found"]);
});

test("the checker reports a fake route that accepts a key missing its scope", () => {
  const routeWithoutScopeCheck: Observation = {
    caller: "missing scope",
    status: 200,
  };
  expect(accessViolations(scopedRoute, routeWithoutScopeCheck)).toEqual([
    "missing scope: got 200, expected 403 forbidden",
  ]);
});

test("the checker reports a fake session-only route that accepts a personal key", () => {
  const routeAcceptingBearer: Observation = {
    caller: "personal key",
    status: 200,
  };
  expect(accessViolations(sessionRoute, routeAcceptingBearer)).toEqual([
    "personal key: got 200, expected 403 session-required",
  ]);
});

test("the checker reports no violations for a correct route", () => {
  const results: Observation[] = [
    { caller: "anonymous", status: 401, type: problemType("unauthenticated") },
    { caller: "missing scope", status: 403, type: problemType("forbidden") },
    { caller: "allowed", status: 200 },
  ];
  expect(
    results.flatMap((result) => accessViolations(scopedRoute, result)),
  ).toEqual([]);
});

test.each(webhookKeyReach)(
  "a workspace owner's key with $scopes on the webhook routes: $reach",
  async ({ scopes, reach }) => {
    const workspace = await setUpWorkspace();
    const { app, admin: owner } = workspace;
    const mia = await addUser(workspace, "mia");
    const coder = await addAgent(workspace, "coder");
    const own = await createProject(workspace, owner, "OWN");
    const other = await createProject(workspace, mia.credentials, "OPS");
    const as = await personalToken(workspace, owner, [...scopes]);
    stubAccessDns();
    const { url } = validBodies.createWebhook;
    const answerTo = async (
      method: string,
      path: string,
      body?: unknown,
      caller: Credentials = as,
    ) =>
      send(app, method, `/api/v1/${path}`, {
        as: caller,
        ...(body === undefined ? {} : { body }),
      });
    const stored = async (method: string, path: string, body: object) =>
      WebhookWithSecret.parse(
        (await answerTo(method, path, { url, ...body }, owner)).body,
      ).id;
    const ofOwnTeam = { resource: "team", teamId: own.id };
    const ownHook = await stored("POST", "webhooks", ofOwnTeam);
    const hidden = [
      WebhookWithSecret.parse(
        (
          await answerTo(
            "POST",
            "webhooks",
            { url, resource: "team", teamId: other.id },
            mia.credentials,
          )
        ).body,
      ).id,
      (await addOlderWebhook(workspace, mia.credentials, { url })).id,
    ];
    const otherHooks = [
      await stored("POST", "webhooks", { resource: "workspace" }),
      await stored("PUT", `agents/${coder.id}/webhook`, {}),
      (await addOlderWebhook(workspace, owner, { url })).id,
    ];

    const onOther = { refused: 403, "own teams": 404, "managed webhooks": 200 };
    const reached = {
      refused: [],
      "own teams": [ownHook],
      "managed webhooks": [ownHook, ...otherHooks].sort(),
    };
    const list = await answerTo("GET", "webhooks");
    expect(list.status).toBe(reach === "refused" ? 403 : 200);
    if (reach !== "refused") {
      const { data } = page(WebhookSubscription).parse(list.body);
      expect(data.map(({ id }) => id).sort()).toEqual(reached[reach]);
    }
    for (const id of hidden) {
      const status = reach === "refused" ? 403 : 404;
      const problem = reach === "refused" ? "forbidden" : "not-found";
      const read = await answerTo("GET", `webhooks/${id}`);
      expect([read.status, read.body]).toMatchObject([
        status,
        { type: problemType(problem) },
      ]);
      expect(
        (await answerTo("PATCH", `webhooks/${id}`, { description: "Renamed" }))
          .status,
      ).toBe(status);
    }
    for (const id of otherHooks) {
      const changed = await answerTo("PATCH", `webhooks/${id}`, {
        description: "Renamed",
      });
      expect(changed.status).toBe(onOther[reach]);
      const read = await answerTo("GET", `webhooks/${id}`);
      expect(read.status).toBe(onOther[reach]);
    }
    const allowed = (status: number) => (reach === "refused" ? 403 : status);
    for (const [method, suffix, body, status] of [
      ["GET", "", undefined, 200],
      ["PATCH", "", { description: "Renamed" }, 200],
      ["POST", "/rotate-secret", undefined, 200],
      ["GET", "/deliveries", undefined, 200],
      ["POST", "/replay", { fromSeq: 1 }, 202],
      ["POST", "/ping", undefined, 202],
      ["DELETE", "", undefined, 204],
    ] as const) {
      const sent = await answerTo(method, `webhooks/${ownHook}${suffix}`, body);
      expect(sent.status, `${method} ${suffix}`).toBe(allowed(status));
    }
    for (const [body, status] of [
      [{ url, ...ofOwnTeam }, allowed(201)],
      [
        { url, resource: "workspace" },
        reach === "managed webhooks" ? 201 : 403,
      ],
      [{ url }, 400],
    ] as const) {
      const sent = await answerTo("POST", "webhooks", body);
      expect(sent.status, JSON.stringify(body)).toBe(status);
    }
  },
);

type RequestParts = {
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  headers?: Record<string, string>;
  body?: unknown;
  form?: Record<string, string>;
};

type Caller = { name: ProbeKind; as?: Credentials };

function callers(
  operationId: OperationId,
  workspace: Awaited<ReturnType<typeof accessWorkspace>>,
): Caller[] {
  const access = accessContract[operationId];
  const callers: Caller[] = [{ name: "anonymous" }];
  if (access.credentials === "none") return callers;
  const key =
    access.scope === null
      ? workspace.exact.get("read")
      : workspace.exact.get(access.scope);
  if (!key) throw new Error(`No key for ${access.scope}`);
  if (access.scope !== null) {
    const missing = workspace.missing.get(access.scope);
    if (!missing) throw new Error(`No key missing ${access.scope}`);
    callers.push({ name: "missing scope", as: missing });
  }
  if (access.credentials === "session")
    callers.push({ name: "personal key", as: key });
  const administrative =
    access.scope === "admin" || access.scope === "webhooks:manage";
  if (access.actor === "people" && !administrative)
    callers.push({ name: "agent", as: workspace.agent });
  if (access.credentials === "session" && administrative)
    callers.push({ name: "member session", as: workspace.member });
  const allowed =
    access.credentials === "session"
      ? (workspace.probeSessions[operationId] ?? workspace.admin)
      : (workspace.probeTokens[operationId] ?? key);
  if (administrative) callers.push({ name: "MCP", as: allowed });
  callers.push({ name: "allowed", as: allowed });
  return callers;
}

async function observe(
  baseUrl: string,
  route: (typeof accessRoutes)[number],
  fixture: RequestParts,
  caller: Caller,
): Promise<Observation> {
  const path = route.path.replace(/\{([^}]+)\}/g, (_, name: string) => {
    const value = fixture.params?.[name];
    if (value === undefined) throw new Error(`Missing path parameter ${name}`);
    return encodeURIComponent(String(value));
  });
  const url = new URL(path, baseUrl);
  for (const [name, value] of Object.entries(fixture.query ?? {})) {
    if (value !== undefined) url.searchParams.set(name, String(value));
  }

  const headers = new Headers(fixture.headers);
  headers.set("origin", publicUrl.origin);
  if (caller.as?.kind === "session")
    headers.set("cookie", `${sessionCookieName}=${caller.as.sessionId}`);
  if (caller.as?.kind === "token")
    headers.set("authorization", `Bearer ${caller.as.secret}`);
  if (caller.name === "MCP") headers.set("Resolay-Client", "mcp");
  let body: string | URLSearchParams | null = null;
  if (fixture.form) {
    body = new URLSearchParams(fixture.form);
  } else if (fixture.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(fixture.body);
  }
  const response = await fetch(url, {
    method: route.method.toUpperCase(),
    headers,
    body,
    redirect: "manual",
  });
  const payload = await response.text();
  const type = response.headers
    .get("content-type")
    ?.startsWith("application/problem+json")
    ? (JSON.parse(payload) as { type: string }).type
    : undefined;
  return {
    caller: caller.name,
    status: response.status,
    ...(type ? { type } : {}),
  };
}

describe("REST operations", () => {
  let workspace: Awaited<ReturnType<typeof accessWorkspace>>;
  let baseUrl: string;
  let originalCertificates: string[] | undefined;
  let oidc: FakeOidcProvider | undefined;
  let server: ReturnType<typeof serve> | undefined;

  afterAll(async () => {
    try {
      const appServer = server;
      if (appServer?.listening) {
        await new Promise<void>((resolve, reject) => {
          appServer.close((error) => (error ? reject(error) : resolve()));
        });
      }
    } finally {
      try {
        await oidc?.close();
      } finally {
        if (originalCertificates)
          setDefaultCACertificates(originalCertificates);
      }
    }
  });

  beforeAll(async () => {
    originalCertificates = getCACertificates("default");
    setDefaultCACertificates([...originalCertificates, loopbackTls.cert]);
    oidc = await startFakeOidcProvider("access");
    const receiver = await startReceiver(loopbackTls);
    workspace = await accessWorkspace(oidc, receiver);

    server = serve({
      fetch: workspace.app.fetch,
      hostname: "127.0.0.1",
      port: 0,
    });
    await once(server, "listening");
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 30_000);

  for (const route of accessRoutes) {
    const access: Access = accessContract[route.operationId];
    const ordinarySessionScope =
      access.credentials === "session" &&
      access.scope !== null &&
      access.scope !== "admin" &&
      access.scope !== "webhooks:manage";
    const name = `${route.operationId} enforces its access contract${
      ordinarySessionScope
        ? ` (every browser session holds ${access.scope})`
        : ""
    }`;
    test(name, async () => {
      stubAccessDns();
      await workspace.prepare[route.operationId]?.();
      const violations: string[] = [];
      for (const caller of callers(route.operationId, workspace)) {
        const observed = await observe(
          baseUrl,
          route,
          workspace.fixtures[route.operationId],
          caller,
        );
        violations.push(...accessViolations(access, observed));
      }
      expect(violations, route.operationId).toEqual([]);
    });
  }
});
