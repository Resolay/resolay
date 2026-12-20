import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { serve } from "@hono/node-server";
import {
  authenticated,
  openApiDocument,
  problemType,
  type Scope,
  sessionCookieName,
  sessionOnly,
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
  expectedRuntimeAccess,
  type Observation,
  type OperationId,
  type ProbeKind,
  stubAccessDns,
} from "./access-contract.ts";
import { type Credentials, publicUrl } from "./client.ts";
import {
  type FakeOidcProvider,
  startFakeOidcProvider,
} from "./fake-oidc-provider.ts";
import { loopbackTls } from "./loopback-tls.ts";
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
  const access = expectedRuntimeAccess(accessContract[operationId]);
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
    const access = accessContract[route.operationId];
    const runtime = expectedRuntimeAccess(access);
    const ordinarySessionScope =
      runtime.credentials === "session" &&
      runtime.scope !== null &&
      runtime.scope !== "admin" &&
      runtime.scope !== "webhooks:manage";
    const name = `${route.operationId} enforces its access contract${
      ordinarySessionScope
        ? ` (every browser session holds ${runtime.scope})`
        : ""
    }`;
    test(name, async () => {
      stubAccessDns();
      if (route.operationId === "previewOAuthClientApproval")
        workspace.preparePreview();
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
