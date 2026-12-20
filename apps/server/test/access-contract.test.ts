import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { serve } from "@hono/node-server";
import {
  authenticated,
  openApiDocument,
  problemType,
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
  excludedOperations,
  expectedRuntimeAccess,
  type Observation,
  type ProbeKind,
  stubAccessDns,
} from "./access-contract.ts";
import { type Credentials, publicUrl } from "./client.ts";
import { startFakeOidcProvider } from "./fake-oidc-provider.ts";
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
  documentedAccess: Access,
  workspace: Awaited<ReturnType<typeof accessWorkspace>>,
): Caller[] {
  const access = expectedRuntimeAccess(documentedAccess);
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
  const allowed = access.credentials === "session" ? workspace.admin : key;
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
  beforeAll(async () => {
    const original = getCACertificates("default");
    setDefaultCACertificates([...original, loopbackTls.cert]);
    afterAll(() => setDefaultCACertificates(original));
    const oidc = await startFakeOidcProvider("access");
    afterAll(() => oidc.close());
    const receiver = await startReceiver(loopbackTls);
    workspace = await accessWorkspace(oidc, receiver);

    const server = serve({
      fetch: workspace.app.fetch,
      hostname: "127.0.0.1",
      port: 0,
    });
    afterAll(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    );
    await once(server, "listening");
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 30_000);

  const deferredOperations = [
    "disableTotp",
    "deleteWebhook",
    "deleteChatIntegration",
  ];
  const probeRoutes = accessRoutes.toSorted(
    (a, b) =>
      Number(deferredOperations.includes(a.operationId)) -
      Number(deferredOperations.includes(b.operationId)),
  );

  for (const route of probeRoutes) {
    test(`${route.operationId} enforces its access contract`, async () => {
      stubAccessDns();
      if (
        route.operationId === "regenerateRecoveryCodes" ||
        route.operationId === "disableTotp"
      )
        workspace.advanceTotpClock();
      const access = accessContract[route.operationId];
      const violations: string[] = [];
      for (const caller of callers(access, workspace)) {
        const observed = await observe(
          baseUrl,
          route,
          workspace.fixtures[route.operationId],
          caller,
        );
        violations.push(...accessViolations(access, observed));
      }
      expect(violations).toEqual([]);
    });
  }
});
