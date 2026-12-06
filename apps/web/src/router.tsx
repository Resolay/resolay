import type { QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  redirect,
} from "@tanstack/react-router";
import { instanceQuery, projectsQuery, signedInUser } from "./api.ts";
import { InviteScreen } from "./screens/invite.tsx";
import { NotFound } from "./screens/not-found.tsx";
import { loadOnMe, OnMeScreen } from "./screens/on-me.tsx";
import { loadProject, ProjectScreen } from "./screens/project.tsx";
import {
  loadProjectSettings,
  ProjectSettingsScreen,
} from "./screens/project-settings.tsx";
import { Pending, RouteError } from "./screens/route-error.tsx";
import { SetupScreen } from "./screens/setup.tsx";
import { SignInScreen } from "./screens/sign-in.tsx";
import { loadTask, TaskScreen } from "./screens/task.tsx";
import { AppShell } from "./shell/app-shell.tsx";

type RouterContext = { queryClient: QueryClient };

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: Outlet,
});

const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/setup",
  beforeLoad: async ({ context: { queryClient } }) => {
    const instance = await queryClient.ensureQueryData(instanceQuery);
    if (instance.setupComplete) throw redirect({ to: "/" });
  },
  component: SetupScreen,
});

const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sign-in",
  validateSearch: (search: Record<string, unknown>) =>
    typeof search.redirect === "string" ? { redirect: search.redirect } : {},
  beforeLoad: async ({ context: { queryClient } }) => {
    const instance = await queryClient.ensureQueryData(instanceQuery);
    if (!instance.setupComplete) throw redirect({ to: "/setup" });
    if (await signedInUser(queryClient)) throw redirect({ to: "/" });
  },
  component: function SignInRoute() {
    return <SignInScreen redirect={signInRoute.useSearch().redirect} />;
  },
});

const inviteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/invite",
  loader: ({ context: { queryClient } }) =>
    queryClient.ensureQueryData(instanceQuery),
  component: InviteScreen,
});

const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "app",
  beforeLoad: async ({ context: { queryClient }, location }) => {
    const instance = await queryClient.ensureQueryData(instanceQuery);
    if (!instance.setupComplete) throw redirect({ to: "/setup" });
    if (!(await signedInUser(queryClient))) {
      throw redirect({
        to: "/sign-in",
        search: location.href === "/" ? {} : { redirect: location.href },
      });
    }
  },
  loader: ({ context: { queryClient } }) =>
    queryClient.ensureQueryData(projectsQuery),
  component: AppShell,
  notFoundComponent: NotFound,
});

const onMeRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/",
  loader: ({ context: { queryClient } }) => loadOnMe(queryClient),
  component: OnMeScreen,
});

const projectRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/projects/$key",
  validateSearch: (search: Record<string, unknown>): { view?: "board" } =>
    search.view === "board" ? { view: "board" } : {},
  loader: ({ context: { queryClient }, params }) =>
    loadProject(queryClient, params.key),
  component: function ProjectRoute() {
    return (
      <ProjectScreen
        projectKey={projectRoute.useParams().key}
        view={projectRoute.useSearch().view ?? "list"}
      />
    );
  },
});

const projectSettingsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/projects/$key/settings",
  loader: ({ context: { queryClient }, params }) =>
    loadProjectSettings(queryClient, params.key),
  component: function ProjectSettingsRoute() {
    return (
      <ProjectSettingsScreen
        projectKey={projectSettingsRoute.useParams().key}
      />
    );
  },
});

const taskRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/tasks/$identifier",
  loader: ({ context: { queryClient }, params }) =>
    loadTask(queryClient, params.identifier),
  component: function TaskRoute() {
    return <TaskScreen identifier={taskRoute.useParams().identifier} />;
  },
});

const routeTree = rootRoute.addChildren([
  setupRoute,
  signInRoute,
  inviteRoute,
  appRoute.addChildren([
    onMeRoute,
    projectRoute,
    projectSettingsRoute,
    taskRoute,
  ]),
]);

export function createAppRouter(queryClient: QueryClient) {
  return createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
    defaultPendingComponent: Pending,
    defaultErrorComponent: RouteError,
    defaultNotFoundComponent: NotFound,
    scrollRestoration: true,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
