import { QueryClient } from "@tanstack/react-query";
import { createMemoryHistory, createRoute } from "@tanstack/react-router";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  instanceQuery,
  meQuery,
  myChatIntegrationsQuery,
  notificationSettingsQuery,
  projectsQuery,
  pushSubscriptionsQuery,
} from "./api.ts";
import { createAppRouter } from "./router.tsx";

vi.hoisted(() => {
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
});

const member = {
  id: "01890000-0000-7000-8000-000000000010",
  kind: "human",
  role: "member",
  workspaceRole: "member",
  handle: "nora",
  displayName: "Nora",
  email: "nora@example.test",
  breakGlass: false,
  createdAt: "2026-01-01T00:00:00Z",
  deactivatedAt: null,
};

beforeEach(() => {
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("location", new URL("https://example.test/"));
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function signedInClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 30_000, retry: false } },
  });
  client.setQueryData(meQuery.queryKey, member as never);
  client.setQueryData(instanceQuery.queryKey, { setupComplete: true } as never);
  client.setQueryData(projectsQuery.queryKey, []);
  client.setQueryData(myChatIntegrationsQuery.queryKey, []);
  client.setQueryData(pushSubscriptionsQuery.queryKey, []);
  client.setQueryData(notificationSettingsQuery.queryKey, {
    notificationChannelPreferences: {
      desktop: true,
      mobile: true,
      email: false,
    },
    notificationCategoryPreferences: {},
  } as never);
  return client;
}

test("/settings opens Notifications when Preferences is absent", async () => {
  const router = createAppRouter(signedInClient());
  router.update({
    ...router.options,
    isServer: false,
    scrollRestoration: false,
    history: createMemoryHistory({ initialEntries: ["/inbox", "/settings"] }),
  });
  await router.load();
  expect(router.state.location.pathname).toBe(
    "/settings/account/notifications",
  );
  router.history.back();
  await router.load();
  expect(router.state.location.pathname).toBe("/inbox");
});

test("/settings opens Preferences when Preferences stands first under Account", async () => {
  const base = createAppRouter(signedInClient());
  const settings = base.routesById["/app/settings"];
  const preferencesRoute = createRoute({
    getParentRoute: () => settings,
    path: "/settings/account/preferences",
    component: () => null,
  });
  const previous = [...(settings.children ?? [])];
  settings.addChildren([preferencesRoute, ...previous] as unknown as never);
  try {
    const router = createAppRouter(signedInClient());
    router.update({
      ...router.options,
      isServer: false,
      scrollRestoration: false,
      history: createMemoryHistory({ initialEntries: ["/settings"] }),
    });
    await router.load();
    expect(router.state.location.pathname).toBe(
      "/settings/account/preferences",
    );
  } finally {
    settings.addChildren(previous as unknown as never);
  }
});
