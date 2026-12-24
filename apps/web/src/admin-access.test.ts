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
  instanceQuery,
  invitesQuery,
  meQuery,
  projectsQuery,
  usersQuery,
  workspaceQuery,
} from "./api.ts";
import {
  auditAccessDeniedKey,
  refreshRoleWhenForbidden,
} from "./audit-access.ts";

const id = "01890000-0000-7000-8000-000000000001";
const admin = {
  id,
  kind: "human",
  role: "admin",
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
    scopes: [],
    projects: [],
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
      onError: (error) => refreshRoleWhenForbidden(queryClient, error),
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
  queryClient.setQueryData(projectsQuery.queryKey, []);
  queryClient.setQueryData(usersQuery.queryKey, [admin, colleague] as never);
  queryClient.setQueryData(invitesQuery.queryKey, []);
  queryClient.setQueryData(workspaceQuery.queryKey, { name: "Acme" } as never);
  return queryClient;
}

async function routerAt(queryClient: QueryClient, path: string) {
  const { createAppRouter } = await import("./router.tsx");
  const router = createAppRouter(queryClient);
  router.update({
    ...router.options,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  return router;
}

async function open(queryClient: QueryClient, path: string) {
  const router = await routerAt(queryClient, path);
  await router.load();
  return router.state.matches.at(-1);
}

async function membersPage(queryClient: QueryClient) {
  const { MembersScreen } = await import("./screens/members.tsx");
  const router = await routerAt(queryClient, "/settings/admin/members");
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
  expect(await membersPage(queryClient)).toContain(colleague.displayName);
  await open(queryClient, "/settings/admin/members");
  const page = await membersPage(queryClient);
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
    expect(await membersPage(queryClient)).toContain(colleague.displayName);
  });
}

for (const path of [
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
]) {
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
    await vi.waitFor(async () =>
      expect(await membersPage(queryClient)).toContain("Not found"),
    );
    close();
  });
}

test("a refusal already recorded by the audit log does not ask for the role again", async () => {
  theServerAnswersMeWith(currentRoleIs("admin"));
  const queryClient = cachedAsAdmin();
  queryClient.setQueryData(auditAccessDeniedKey, { userId: id });
  const close = onAnOpenPage(queryClient);
  await expect(refusedRequests.read(queryClient)).rejects.toThrow();
  expect(requested).toEqual(["/api/v1/users"]);
  close();
});
