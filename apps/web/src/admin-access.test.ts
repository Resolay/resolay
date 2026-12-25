import { updateWorkspaceRoute } from "@resolay/schema";
import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
import {
  createMemoryHistory,
  RouterContextProvider,
} from "@tanstack/react-router";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  api,
  auditEntryTypesQuery,
  checkTheSession,
  instanceQuery,
  invitesQuery,
  meQuery,
  projectsQuery,
  usersQuery,
  workspaceQuery,
} from "./api.ts";
import {
  auditAccessDeniedKey,
  handleAuditQueryError,
  refreshRoleWhenForbidden,
} from "./audit-access.ts";
import { changesQuery } from "./follow-changes.ts";
import { createAppRouter } from "./router.tsx";
import { MembersScreen } from "./screens/members.tsx";
import { sessionEnded } from "./session-tabs.ts";

vi.hoisted(() => {
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
});

const id = "01890000-0000-7000-8000-000000000001";
const admin = {
  id,
  kind: "human",
  role: "admin",
  workspaceRole: "owner",
  handle: "ada",
  displayName: "Ada",
  email: "ada@example.test",
  breakGlass: false,
  createdAt: "2026-01-01T00:00:00Z",
  deactivatedAt: null,
};
const currentRoleIs = (role: "admin" | "member") => () =>
  Response.json({
    ...admin,
    role,
    workspaceRole: role === "admin" ? "owner" : "member",
    scopes: [],
    projects: [],
    session: { endsAt: "2026-01-31T00:00:00Z" },
    hasPassword: true,
  });
const colleague = {
  ...admin,
  id: "01890000-0000-7000-8000-000000000002",
  displayName: "Grace",
  email: "grace@example.test",
};

let requested: string[];

beforeEach(() => {
  requested = [];
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("location", new URL("https://example.test/"));
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function theServerAnswersMeWith(answer: () => Response) {
  vi.stubGlobal("fetch", async (request: Request) => {
    const { pathname } = new URL(request.url);
    requested.push(pathname);
    return pathname === "/api/v1/me" ? answer() : forbidden();
  });
}

function unauthenticated() {
  return Response.json(
    {
      type: "urn:resolay:problem:unauthenticated",
      title: "Sign in",
      status: 401,
    },
    { status: 401, headers: { "content-type": "application/problem+json" } },
  );
}

function forbidden() {
  return Response.json(
    {
      type: "urn:resolay:problem:forbidden",
      title: "Not allowed",
      status: 403,
    },
    { status: 403, headers: { "content-type": "application/problem+json" } },
  );
}

function cachedAsAdmin() {
  const queryClient: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, { queryKey }) => {
        handleAuditQueryError(queryClient, error, queryKey);
        refreshRoleWhenForbidden(queryClient, error, queryKey);
      },
    }),
    mutationCache: new MutationCache({
      onError: (error) => refreshRoleWhenForbidden(queryClient, error),
    }),
    defaultOptions: { queries: { staleTime: 30_000, retry: false } },
  });
  queryClient.setQueryData(meQuery.queryKey, admin as never);
  queryClient.setQueryData(instanceQuery.queryKey, {
    setupComplete: true,
  } as never);
  queryClient.setQueryData(changesQuery.queryKey, {
    lastSeq: 1,
    notificationsDue: false,
  });
  queryClient.setQueryData(projectsQuery.queryKey, []);
  queryClient.setQueryData(usersQuery.queryKey, [admin, colleague] as never);
  queryClient.setQueryData(invitesQuery.queryKey, []);
  queryClient.setQueryData(workspaceQuery.queryKey, { name: "Acme" } as never);
  return queryClient;
}

function routerAt(queryClient: QueryClient, path: string) {
  const router = createAppRouter(queryClient);
  router.update({
    ...router.options,
    isServer: false,
    scrollRestoration: false,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  return router;
}

async function goTo(router: ReturnType<typeof routerAt>, href: string) {
  router.history.push(href);
  await router.load();
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

async function open(queryClient: QueryClient, path: string) {
  const router = routerAt(queryClient, path);
  await router.load();
  return router.state.matches.at(-1);
}

function membersPage(queryClient: QueryClient) {
  const router = routerAt(queryClient, "/settings/admin/members");
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(
        RouterContextProvider,
        { router } as never,
        createElement(MembersScreen),
      ),
    ),
  );
}

test("a demoted admin who opens Members does not see the cached members", async () => {
  theServerAnswersMeWith(currentRoleIs("member"));
  const queryClient = cachedAsAdmin();
  expect(membersPage(queryClient)).toContain(colleague.displayName);
  await open(queryClient, "/settings/admin/members");
  const page = membersPage(queryClient);
  expect(page).toContain("Not found");
  expect(page).not.toContain(colleague.displayName);
});

for (const [name, answer] of [
  ["the server confirms the role", currentRoleIs("admin")],
  ["the role cannot be read", () => new Response(null, { status: 503 })],
] as const) {
  test(`an admin still sees the cached members when ${name}`, async () => {
    theServerAnswersMeWith(answer);
    const queryClient = cachedAsAdmin();
    const page = await open(queryClient, "/settings/admin/members");
    expect(page?.status).toBe("success");
    expect(requested).toEqual(["/api/v1/me"]);
    expect(membersPage(queryClient)).toContain(colleague.displayName);
  });
}

const adminPaths = [
  "workspace",
  "members",
  "security",
  "oauth-clients",
  `oauth-clients/${id}`,
  `oauth-clients/approvals/${id}`,
  "webhooks",
  `webhooks/${id}`,
  "agents",
  `agents/${id}`,
  "audit-log",
];

for (const path of adminPaths) {
  test(`opening /settings/admin/${path} asks for the current role before any admin data`, async () => {
    theServerAnswersMeWith(currentRoleIs("member"));
    await open(cachedAsAdmin(), `/settings/admin/${path}`);
    expect(requested).toEqual(["/api/v1/me"]);
  });
}

function onAnOpenPage(queryClient: QueryClient) {
  return new QueryObserver(queryClient, meQuery).subscribe(() => {});
}

const refusedRequests = {
  read: (queryClient: QueryClient) =>
    queryClient.fetchQuery({ ...usersQuery, staleTime: 0 }),
  write: (queryClient: QueryClient) =>
    queryClient
      .getMutationCache()
      .build(queryClient, {
        mutationFn: () =>
          api.request(updateWorkspaceRoute, { body: { name: "Acme" } }),
      })
      .execute(undefined),
};

for (const [kind, send] of Object.entries(refusedRequests)) {
  test(`a refused ${kind} hides the members an open page shows to a demoted admin`, async () => {
    theServerAnswersMeWith(currentRoleIs("member"));
    const queryClient = cachedAsAdmin();
    const close = onAnOpenPage(queryClient);
    await expect(send(queryClient)).rejects.toThrow();
    await vi.waitFor(() =>
      expect(membersPage(queryClient)).toContain("Not found"),
    );
    close();
  });
}

test("a refused role read is not repeated", async () => {
  theServerAnswersMeWith(() =>
    requested.length > 3 ? currentRoleIs("admin")() : forbidden(),
  );
  const queryClient = cachedAsAdmin();
  const close = onAnOpenPage(queryClient);
  await queryClient.refetchQueries({ queryKey: meQuery.queryKey, exact: true });
  await settled();
  expect(requested).toEqual(["/api/v1/me"]);
  close();
});

test("a refusal after an earlier audit log denial and a new promotion hides the members", async () => {
  theServerAnswersMeWith(currentRoleIs("member"));
  const queryClient = cachedAsAdmin();
  const close = onAnOpenPage(queryClient);
  await expect(queryClient.fetchQuery(auditEntryTypesQuery)).rejects.toThrow();
  await vi.waitFor(() =>
    expect(membersPage(queryClient)).toContain("Not found"),
  );
  theServerAnswersMeWith(currentRoleIs("admin"));
  await queryClient.refetchQueries({ queryKey: meQuery.queryKey, exact: true });
  expect(membersPage(queryClient)).toContain(colleague.displayName);
  theServerAnswersMeWith(currentRoleIs("member"));
  await expect(refusedRequests.read(queryClient)).rejects.toThrow();
  await vi.waitFor(() =>
    expect(membersPage(queryClient)).toContain("Not found"),
  );
  close();
});

test("an open audit log that shows a denial does not read the role again for each refused read", async () => {
  theServerAnswersMeWith(currentRoleIs("admin"));
  const queryClient = cachedAsAdmin();
  queryClient.setQueryData(auditAccessDeniedKey, { userId: id });
  const close = onAnOpenPage(queryClient);
  const closeAuditLog = new QueryObserver(queryClient, {
    queryKey: auditAccessDeniedKey,
    enabled: false,
  }).subscribe(() => {});
  await expect(refusedRequests.read(queryClient)).rejects.toThrow();
  await settled();
  expect(requested).toEqual(["/api/v1/users"]);
  closeAuditLog();
  close();
});

test("an admin whose session ended keeps the open page until the same person has signed in again", async () => {
  theServerAnswersMeWith(currentRoleIs("admin"));
  const queryClient = cachedAsAdmin();
  const router = routerAt(queryClient, "/projects");
  await router.load();
  await checkTheSession();
  theServerAnswersMeWith(unauthenticated);
  const opened = goTo(router, "/settings/admin/members");
  await vi.waitFor(() => expect(sessionEnded()).toBe(true));
  expect(router.state.resolvedLocation?.pathname).toBe("/projects");
  theServerAnswersMeWith(currentRoleIs("admin"));
  await checkTheSession();
  await opened;
  expect(sessionEnded()).toBe(false);
  expect(router.state.resolvedLocation?.pathname).toBe(
    "/settings/admin/members",
  );
  expect(queryClient.getQueryData(meQuery.queryKey)?.id).toBe(id);
});

for (const path of [
  "agents",
  "webhooks",
  "oauth-clients",
  "oauth-clients/approvals",
]) {
  test(`moving between two ${path} pages reads the role again`, async () => {
    theServerAnswersMeWith(currentRoleIs("member"));
    const queryClient = cachedAsAdmin();
    const router = routerAt(queryClient, `/settings/admin/${path}/${id}`);
    await router.load();
    queryClient.setQueryData(meQuery.queryKey, admin as never);
    requested = [];
    await goTo(router, `/settings/admin/${path}/${colleague.id}`);
    expect(requested).toEqual(["/api/v1/me"]);
  });
}

test("changing an audit log filter does not read the role again", async () => {
  theServerAnswersMeWith(currentRoleIs("member"));
  const router = routerAt(cachedAsAdmin(), "/settings/admin/audit-log");
  await router.load();
  requested = [];
  await goTo(router, "/settings/admin/audit-log?hideSignIns=true");
  expect(router.state.location.search).toEqual({ hideSignIns: true });
  expect(requested).toEqual([]);
});

test.each(adminPaths)(
  "preloading /settings/admin/%s sends no request",
  async (path) => {
    theServerAnswersMeWith(currentRoleIs("admin"));
    const router = routerAt(cachedAsAdmin(), "/projects");
    await router.load();
    requested = [];
    await router.preloadRoute({ to: `/settings/admin/${path}` as never });
    expect(requested).toEqual([]);
  },
);
