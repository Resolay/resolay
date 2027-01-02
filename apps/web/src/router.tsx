import {
  accountSecurityPath,
  IdentityLinkResult,
  oauthConsentPagePath,
  SsoDenyReason,
  type TeamViewType,
  ViewId,
} from "@resolay/schema";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  defaultParseSearch,
  defaultStringifySearch,
  lazyRouteComponent,
  Outlet,
  type ParsedLocation,
  redirect,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { activitySearchOf, thisWeek } from "./activity.ts";
import {
  actorsQuery,
  findProject,
  inboxQuery,
  instanceQuery,
  joinableTeamsQuery,
  meQuery,
  myChatIntegrationsQuery,
  notificationSettingsQuery,
  outcomeNoticesQuery,
  projectsQuery,
  pushSubscriptionsQuery,
  signedInUser,
  totpQuery,
  viewPreferencesQuery,
  viewQuery,
  viewsQuery,
} from "./api.ts";
import { auditLogSearchOf } from "./audit-log.ts";
import { favoritesQuery } from "./favorites.ts";
import { returnAfterSignIn } from "./forms.ts";
import {
  type AssignedSearch,
  assignedView,
  type MyTasksView,
} from "./my-tasks.ts";
import { outcomeSearch, projectTaskSearch } from "./outcome-search.ts";
import { workspaceGroupingOf } from "./saved-view.ts";
import { ActivityScreen } from "./screens/activity.tsx";
import { AgentWorkScreen } from "./screens/agent-work.tsx";
import { EmailUnsubscribeScreen } from "./screens/email-unsubscribe.tsx";
import { InboxScreen } from "./screens/inbox.tsx";
import { InviteScreen } from "./screens/invite.tsx";
import {
  loadMyTasks,
  MyTasksError,
  MyTasksLayout,
  MyTasksList,
} from "./screens/my-tasks.tsx";
import { NotFound } from "./screens/not-found.tsx";
import { OutcomeScreen } from "./screens/outcome.tsx";
import { OutcomesScreen } from "./screens/outcomes.tsx";
import { Pending, RouteError, TaskRouteError } from "./screens/route-error.tsx";
import type { LinkResultSearch } from "./screens/security-and-access.tsx";
import { SetupScreen } from "./screens/setup.tsx";
import { SignInScreen } from "./screens/sign-in.tsx";
import { SignInAgain } from "./screens/sign-in-again.tsx";
import { SignInLinkScreen } from "./screens/sign-in-link.tsx";
import { loadTask, TaskScreen } from "./screens/task.tsx";
import { loadProject, loadTeam, ProjectScreen } from "./screens/team.tsx";
import { TeamsScreen } from "./screens/teams.tsx";
import { ViewsScreen } from "./screens/views.tsx";
import type { WorkspaceSearch } from "./screens/workspace-views.tsx";
import { settings, settingsScreen } from "./settings-chunk.tsx";
import { AppShell } from "./shell/app-shell.tsx";
import {
  type TeamSearch,
  type TextSearch,
  teamSearchOf,
  textOf,
} from "./task-filters.ts";
import { isTeamSettingsSection } from "./team-settings-sections.ts";
import { LoadingRows } from "./ui/loading-rows.tsx";
import { OfflineBanner } from "./ui/offline-banner.tsx";

type RouterContext = { queryClient: QueryClient };

const rootRoute = createRootRouteWithContext<RouterContext>()({
  notFoundComponent: function RootNotFound() {
    const { data: me, isLoading } = useQuery({ ...meQuery, retry: false });
    if (isLoading) return <Pending />;
    return me ? (
      <AppShell>
        <NotFound />
      </AppShell>
    ) : (
      <NotFound standalone />
    );
  },
  component: function Root() {
    return (
      <>
        <OfflineBanner />
        <Outlet />
        <SignInAgain />
      </>
    );
  },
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

const signInSearch = (
  search: Record<string, unknown>,
): { redirect?: string | undefined; denied?: SsoDenyReason | undefined } => ({
  redirect: typeof search.redirect === "string" ? search.redirect : undefined,
  denied: SsoDenyReason.safeParse(search.denied).data,
});

async function leaveSignInPage({
  context: { queryClient },
  search,
}: {
  context: RouterContext;
  search: ReturnType<typeof signInSearch>;
}) {
  const instance = await queryClient.ensureQueryData(instanceQuery);
  if (!instance.setupComplete) throw redirect({ to: "/setup" });
  const showsRefusal = search.denied !== undefined;
  if (!showsRefusal && (await signedInUser(queryClient))) {
    throw redirect(returnAfterSignIn(search.redirect));
  }
}

const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sign-in",
  validateSearch: signInSearch,
  beforeLoad: leaveSignInPage,
  component: function SignInRoute() {
    const { redirect, denied } = signInRoute.useSearch();
    return <SignInScreen redirect={redirect} denied={denied} />;
  },
});

const signInLinkRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sign-in/link",
  component: SignInLinkScreen,
});

const inviteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/invite",
  loader: ({ context: { queryClient } }) =>
    queryClient.ensureQueryData(instanceQuery),
  component: InviteScreen,
});

const emailUnsubscribeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/email-unsubscribe",
  validateSearch: (search: Record<string, unknown>) =>
    typeof search.token === "string" ? { token: search.token } : {},
  component: function EmailUnsubscribeRoute() {
    return (
      <EmailUnsubscribeScreen token={emailUnsubscribeRoute.useSearch().token} />
    );
  },
});

function signInRedirect({ href, pathname, search }: ParsedLocation) {
  const back =
    pathname === "/settings/admin/github" && "code" in search
      ? `${pathname}?code=unused&state=unused`
      : href;
  return redirect({
    to: "/sign-in",
    search: back === "/" ? {} : { redirect: back },
  });
}

async function signInFirst({
  context: { queryClient },
  location,
}: {
  context: RouterContext;
  location: ParsedLocation;
}) {
  const instance = await queryClient.ensureQueryData(instanceQuery);
  if (!instance.setupComplete) throw redirect({ to: "/setup" });
  if (!(await signedInUser(queryClient))) throw signInRedirect(location);
}

const oauthConsentRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: oauthConsentPagePath,
  validateSearch: (search: Record<string, unknown>): { request?: string } =>
    typeof search.request === "string" ? { request: search.request } : {},
  beforeLoad: signInFirst,
  component: settingsScreen(
    ({ OAuthConsentScreen }): (() => ReactNode) =>
      () => (
        <OAuthConsentScreen request={oauthConsentRoute.useSearch().request} />
      ),
  ),
});

const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "app",
  beforeLoad: signInFirst,
  loader: ({ context: { queryClient }, location, cause }) => {
    const aside = !location.pathname.startsWith("/settings");
    const people =
      aside && queryClient.prefetchQuery({ ...actorsQuery, retry: false });
    const readTotp =
      cause === "enter" &&
      queryClient.getQueryData(meQuery.queryKey)?.breakGlass;
    return Promise.all([
      queryClient.ensureQueryData(projectsQuery),
      !location.pathname.startsWith("/teams/") && people,
      (aside || readTotp) &&
        Promise.race([
          Promise.all([
            aside &&
              queryClient.prefetchQuery({ ...favoritesQuery, retry: false }),
            readTotp &&
              queryClient.prefetchQuery({ ...totpQuery, retry: false }),
          ]),
          new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
        ]),
    ]);
  },
  component: AppShell,
  notFoundComponent: () => <NotFound />,
});

const homeRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/",
  beforeLoad: () => {
    throw redirect({ to: "/my-tasks/assigned", replace: true });
  },
});

const myTasksRoute = createRoute({
  getParentRoute: () => appRoute,
  id: "my-tasks",
  validateSearch: (search): TextSearch => ({ q: textOf(search.q) }),
  component: MyTasksLayout,
});

const myTasksAssignedRoute = createRoute({
  getParentRoute: () => myTasksRoute,
  path: "/my-tasks/assigned",
  validateSearch: (search: Record<string, unknown>): AssignedSearch =>
    search.holder === "me" ? { holder: "me" } : {},
  loaderDeps: ({ search }) => ({ view: assignedView(search), q: search.q }),
  loader: ({ context: { queryClient }, deps }) =>
    loadMyTasks(queryClient, deps.view, deps.q),
  pendingComponent: LoadingRows,
  errorComponent: MyTasksError,
  component: function MyTasksAssignedRoute() {
    return <MyTasksList view={myTasksAssignedRoute.useLoaderDeps().view} />;
  },
});

function myTasksListRoute<Path extends `/my-tasks/${string}`>(
  path: Path,
  view: MyTasksView,
) {
  return createRoute({
    getParentRoute: () => myTasksRoute,
    path,
    loaderDeps: ({ search }) => ({ q: search.q }),
    loader: ({ context: { queryClient }, deps }) =>
      loadMyTasks(queryClient, view, deps.q),
    pendingComponent: LoadingRows,
    errorComponent: MyTasksError,
    component: function MyTasksListRoute() {
      return <MyTasksList view={view} />;
    },
  });
}

const agentWorkRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/agents",
  validateSearch: (
    s,
  ): {
    agent?: string;
    scope?: "mine" | "all";
    closed?: true;
    blocked?: true;
    view?: string;
    timeline?: 7 | 30;
  } => ({
    ...(s.view !== undefined && { view: ViewId.safeParse(s.view).data ?? "" }),
    ...(typeof s.agent === "string" && { agent: s.agent }),
    ...((s.scope === "mine" || s.scope === "all") && { scope: s.scope }),
    ...(!s.agent &&
      s.view === undefined &&
      (s.closed === true || s.closed === "true") && { closed: true }),
    ...(!s.agent &&
      (s.blocked === true || s.blocked === "true") && { blocked: true }),
    ...((s.timeline === 7 || s.timeline === 30) && { timeline: s.timeline }),
  }),
  beforeLoad: ({ search }) => {
    if (search.closed)
      throw redirect({
        to: "/activity",
        search: { ...thisWeek, period: "day", outcome: "closed" },
      });
  },
  component: AgentWorkScreen,
});

const inboxRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/inbox",
  validateSearch: (search: Record<string, unknown>): { tab?: "other" } =>
    search.tab === "other" ? { tab: "other" } : {},
  loader: ({ context: { queryClient } }) => {
    void queryClient.prefetchQuery(outcomeNoticesQuery);
    return queryClient.ensureQueryData(inboxQuery);
  },
  component: function InboxRoute() {
    return <InboxScreen tab={inboxRoute.useSearch().tab ?? "priority"} />;
  },
});

const activityRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/activity",
  validateSearch: activitySearchOf,
  component: function ActivityRoute() {
    return <ActivityScreen search={activityRoute.useSearch()} />;
  },
});

const workspaceViewsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/views/{-$id}",
  validateSearch: (search): WorkspaceSearch => ({
    ...(search.layout === "list" || search.layout === "board"
      ? { layout: search.layout }
      : {}),
    ...(workspaceGroupingOf(search.group) && {
      group: workspaceGroupingOf(search.group),
    }),
    ...(search.filter !== undefined && { filter: search.filter }),
    ...(search.draft !== undefined && { draft: search.draft }),
    ...(search.order !== undefined && { order: search.order }),
    ...(search.fields !== undefined && { fields: search.fields }),
    completed:
      search.completed === "all" || search.completed === "none"
        ? search.completed
        : undefined,
  }),
  component: lazyRouteComponent(async () => {
    const { WorkspaceViews } = await import("./screens/workspace-views.tsx");
    return {
      default: () => (
        <WorkspaceViews
          search={workspaceViewsRoute.useSearch()}
          id={workspaceViewsRoute.useParams().id}
        />
      ),
    };
  }),
});

const outcomesRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/projects",
  validateSearch: outcomeSearch,
  component: function OutcomesRoute() {
    return <OutcomesScreen search={outcomesRoute.useSearch()} />;
  },
});

const outcomeRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/project/$id",
  validateSearch: projectTaskSearch,
  loader: ({ context: { queryClient } }) =>
    void queryClient.prefetchQuery(
      viewPreferencesQuery({ viewType: "outcomeTasks" }),
    ),
  component: function OutcomeRoute() {
    return (
      <OutcomeScreen
        id={outcomeRoute.useParams().id}
        search={outcomeRoute.useSearch()}
      />
    );
  },
});

const initiativeRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/initiative/$id",
  validateSearch: ({ show }: Record<string, unknown>): { show?: unknown } => ({
    show,
  }),
  component: lazyRouteComponent(
    () => import("./screens/initiative.tsx"),
    "InitiativeScreen",
  ),
});

const milestoneRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/milestone/$id",
  validateSearch: ({ show }: Record<string, unknown>): { show?: unknown } => ({
    show,
  }),
  component: lazyRouteComponent(
    () => import("./screens/initiative.tsx"),
    "MilestoneScreen",
  ),
});

const teamsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/teams",
  loader: ({ context: { queryClient } }) =>
    queryClient.ensureQueryData(joinableTeamsQuery),
  component: TeamsScreen,
});

const projectRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/teams/$key",
  validateSearch: teamSearchOf,
  beforeLoad: async ({ context: { queryClient }, params, location }) => {
    const project = await findProject(queryClient, params.key);
    if (project !== undefined && project.key !== params.key) {
      throw redirect({
        href: `${location.pathname.replace(/^\/teams\/[^/]+/i, `/teams/${encodeURIComponent(project.key)}`)}${location.searchStr}${location.hash ? `#${location.hash}` : ""}`,
        replace: true,
      });
    }
    return { project };
  },
});

function teamViewRoute<Path extends string>(
  path: Path,
  viewType: TeamViewType,
) {
  return createRoute({
    getParentRoute: () => projectRoute,
    path,
    loaderDeps: ({ search }) => ({ q: search.q }),
    loader: ({ context: { queryClient, project }, deps }) =>
      project && loadProject(queryClient, project, viewType, deps.q),
    component: function TeamViewRoute() {
      const { project } = projectRoute.useRouteContext();
      const search: TeamSearch = projectRoute.useSearch();
      return (
        <ProjectScreen
          projectId={project?.id ?? null}
          teamKey={projectRoute.useParams().key}
          viewType={viewType}
          search={search}
        />
      );
    },
  });
}

const viewsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/views/{-$id}",
  validateSearch: ({ draft }: Record<string, unknown>): { draft?: unknown } =>
    draft === undefined ? {} : { draft },
  loader: async ({ context: { queryClient, project }, params: { id } }) => {
    if (!project) return;
    await Promise.all([
      loadTeam(queryClient, project),
      id
        ? queryClient.prefetchQuery(viewQuery(id))
        : queryClient.prefetchQuery(viewsQuery(project.key)),
    ]);
  },
  component: function ViewsRoute() {
    const { project } = projectRoute.useRouteContext();
    const { id } = viewsRoute.useParams();
    return <ViewsScreen projectId={project?.id ?? null} id={id} />;
  },
});

const teamMembersRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/members",
  loader: ({ context: { queryClient, project } }) =>
    project && loadTeam(queryClient, project),
  component: settingsScreen(
    ({ TeamMembersScreen }): (() => ReactNode) =>
      () => (
        <TeamMembersScreen id={projectRoute.useRouteContext().project?.id} />
      ),
  ),
});

const legacyProjectRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/projects/$key",
  beforeLoad: ({ params, location }) => {
    throw redirect({
      href: `/teams/${encodeURIComponent(params.key)}${location.searchStr}${location.hash ? `#${location.hash}` : ""}`,
      replace: true,
    });
  },
});

const settingsRoute = createRoute({
  getParentRoute: () => appRoute,
  id: "settings",
});

const projectSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/teams/$key/settings/{-$section}",
  beforeLoad: async ({ context: { queryClient }, params, location }) => {
    const section = params.section ?? "general";
    if (!isTeamSettingsSection(section)) return {};
    const project = await findProject(queryClient, params.key);
    const key = project?.key ?? params.key;
    const fragment =
      location.hash === "name-and-key" ? "general" : location.hash;
    const legacy =
      params.section === undefined && isTeamSettingsSection(fragment);
    if (legacy || key !== params.key) {
      const page = legacy ? fragment : params.section;
      const path = `/teams/${encodeURIComponent(key)}/settings${page ? `/${page}` : ""}`;
      const hash = !legacy && location.hash ? `#${location.hash}` : "";
      throw redirect({ href: path + location.searchStr + hash, replace: true });
    }
    return { project, section };
  },
  loader: async ({ context: { queryClient, project, section } }) => {
    if (!project || !section) return null;
    await (await settings()).loadProjectSettings(queryClient, project, section);
    return project.id;
  },
  component: settingsScreen(
    ({ ProjectSettingsScreen }): (() => ReactNode) =>
      () => (
        <ProjectSettingsScreen
          projectId={projectSettingsRoute.useLoaderData()}
          section={projectSettingsRoute.useRouteContext().section}
        />
      ),
  ),
});

const projectWebhookRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/teams/$key/settings/webhooks/$id",
  beforeLoad: async ({ context: { queryClient }, params, location }) => {
    const project = await findProject(queryClient, params.key);
    if (project !== undefined && project.key !== params.key) {
      throw redirect({
        href: `/teams/${encodeURIComponent(project.key)}/settings/webhooks/${encodeURIComponent(params.id)}${location.searchStr}${location.hash ? `#${location.hash}` : ""}`,
        replace: true,
      });
    }
    return { project };
  },
  loader: async ({ context: { queryClient, project }, params }) => {
    if (project === undefined) return null;
    await (await settings()).loadTeamWebhook(queryClient, project, params.id);
    return project.id;
  },
  component: settingsScreen(
    ({ TeamWebhookScreen }): (() => ReactNode) =>
      () => (
        <TeamWebhookScreen
          projectId={projectWebhookRoute.useLoaderData()}
          id={projectWebhookRoute.useParams().id}
        />
      ),
  ),
});

const legacyProjectSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/projects/$key/settings",
  beforeLoad: ({ params, location }) => {
    throw redirect({
      href: `/teams/${encodeURIComponent(params.key)}/settings${location.searchStr}${location.hash ? `#${location.hash}` : ""}`,
      replace: true,
    });
  },
});

const preferencesRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/settings/account/preferences",
  component: lazyRouteComponent(settings, "PreferencesScreen"),
});

const notificationsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/settings/account/notifications",
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.ensureQueryData(myChatIntegrationsQuery),
      queryClient.ensureQueryData(notificationSettingsQuery),
      queryClient.ensureQueryData(pushSubscriptionsQuery),
    ]),
  component: lazyRouteComponent(settings, "NotificationsScreen"),
});

const securityAndAccessRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: accountSecurityPath,
  validateSearch: (search: Record<string, unknown>): LinkResultSearch => {
    const result = IdentityLinkResult.safeParse(search.result);
    return typeof search.link === "string" && result.success
      ? { link: search.link, result: result.data }
      : {};
  },
  loader: async ({ context: { queryClient } }) =>
    (await settings()).loadSecurityAndAccess(queryClient),
  component: settingsScreen(
    ({ SecurityAndAccessScreen }): (() => ReactNode) =>
      () => (
        <SecurityAndAccessScreen
          linkResult={securityAndAccessRoute.useSearch()}
        />
      ),
  ),
});

const apiKeysRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/settings/account/api-keys",
  loader: async ({ context: { queryClient } }) =>
    (await settings()).loadApiKeys(queryClient),
  component: lazyRouteComponent(settings, "ApiKeysScreen"),
});

async function readCurrentRole({
  cause,
  context: { queryClient },
}: {
  cause: "preload" | "enter" | "stay";
  context: RouterContext;
}) {
  if (cause === "preload") return;
  await queryClient
    .fetchQuery({ ...meQuery, staleTime: 0, retry: false })
    .catch(() => {});
}

const adminScreen = { beforeLoad: readCurrentRole, preload: false } as const;

const workspaceSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/settings/admin/workspace",
  ...adminScreen,
  loader: async ({ context: { queryClient } }) =>
    (await settings()).loadWorkspaceSettings(queryClient),
  component: lazyRouteComponent(settings, "WorkspaceSettingsScreen"),
});

const membersRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/settings/admin/members",
  ...adminScreen,
  loader: async ({ context: { queryClient } }) =>
    (await settings()).loadMembers(queryClient),
  component: lazyRouteComponent(settings, "MembersScreen"),
});

const workspaceSecurityRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/settings/admin/security",
  ...adminScreen,
  loader: async ({ context: { queryClient } }) =>
    (await settings()).loadWorkspaceSecurity(queryClient),
  component: lazyRouteComponent(settings, "WorkspaceSecurityScreen"),
});

const oauthClientSettingsLayout = createRoute({
  getParentRoute: () => settingsRoute,
  id: "oauth-client-settings",
  component: lazyRouteComponent(settings, "OAuthClientSettings"),
});

const oauthClientsRoute = createRoute({
  getParentRoute: () => oauthClientSettingsLayout,
  path: "/settings/admin/oauth-clients",
  ...adminScreen,
  loader: async ({ context: { queryClient } }) =>
    (await settings()).loadOAuthClients(queryClient),
  component: lazyRouteComponent(settings, "OAuthClientsScreen"),
});

const agentsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/settings/admin/agents",
  ...adminScreen,
  loader: async ({ context: { queryClient } }) =>
    (await settings()).loadAgents(queryClient),
  component: lazyRouteComponent(settings, "AgentsScreen"),
});

const agentRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/settings/admin/agents/$id",
  ...adminScreen,
  loader: async ({ context: { queryClient }, params }) =>
    (await settings()).loadAgent(queryClient, params.id),
  component: settingsScreen(({ AgentScreen }): (() => ReactNode) => () => (
    <AgentScreen id={agentRoute.useParams().id} />
  )),
});

const auditLogRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/settings/admin/audit-log",
  ...adminScreen,
  beforeLoad: (options) =>
    options.cause === "enter" ? readCurrentRole(options) : undefined,
  validateSearch: auditLogSearchOf,
  loaderDeps: ({ search }) => ({ search }),
  loader: async ({ context: { queryClient }, deps }) =>
    (await settings()).loadAuditLog(queryClient, deps.search),
  component: settingsScreen(({ AuditLogScreen }): (() => ReactNode) => () => (
    <AuditLogScreen search={auditLogRoute.useSearch()} />
  )),
});

const oauthClientRoute = createRoute({
  getParentRoute: () => oauthClientSettingsLayout,
  path: "/settings/admin/oauth-clients/$id",
  ...adminScreen,
  loader: async ({ context: { queryClient }, params }) =>
    (await settings()).loadOAuthClient(queryClient, params.id),
  component: settingsScreen(
    ({ OAuthClientScreen }): (() => ReactNode) =>
      () => <OAuthClientScreen id={oauthClientRoute.useParams().id} />,
  ),
});

const oauthClientApprovalRoute = createRoute({
  getParentRoute: () => oauthClientSettingsLayout,
  path: "/settings/admin/oauth-clients/approvals/$id",
  ...adminScreen,
  loader: async ({ context: { queryClient }, params }) =>
    (await settings()).loadOAuthClientApproval(queryClient, params.id),
  component: settingsScreen(
    ({ OAuthClientApprovalScreen }): (() => ReactNode) =>
      () => (
        <OAuthClientApprovalScreen
          id={oauthClientApprovalRoute.useParams().id}
        />
      ),
  ),
});

const webhooksRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/settings/admin/webhooks",
  ...adminScreen,
  loader: async ({ context: { queryClient } }) =>
    (await settings()).loadWebhooks(queryClient),
  component: lazyRouteComponent(settings, "WebhooksScreen"),
});

const githubRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/settings/admin/github",
  ...adminScreen,
  validateSearch: ({ code, state }: Record<string, unknown>) =>
    typeof code === "string" && typeof state === "string"
      ? { code, state }
      : {},
  component: settingsScreen(({ GitHubScreen }): (() => ReactNode) => () => (
    <GitHubScreen returned={githubRoute.useSearch()} />
  )),
});

const webhookRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/settings/admin/webhooks/$id",
  ...adminScreen,
  loader: async ({ context: { queryClient }, params }) =>
    (await settings()).loadWebhook(queryClient, params.id),
  component: settingsScreen(({ WebhookScreen }): (() => ReactNode) => () => (
    <WebhookScreen id={webhookRoute.useParams().id} />
  )),
});

type AccountRoute = { options: { path?: typeof accountSecurityPath } };
const settingsIndexRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/settings/",
  beforeLoad: () => {
    const list = settingsRoute.children as AccountRoute[];
    const to =
      list.find((r) => r.options.path?.startsWith("/settings/account/"))
        ?.options.path ?? "/settings/account/notifications";
    throw redirect({ to, replace: true });
  },
});

const unknownSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/settings/$",
  component: NotFound,
});

const taskRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/tasks/$identifier",
  errorComponent: TaskRouteError,
  loader: async ({ context: { queryClient }, params, location }) => {
    const task = await loadTask(queryClient, params.identifier);
    if (task.identifier !== params.identifier) {
      throw redirect({
        to: "/tasks/$identifier",
        params: { identifier: task.identifier },
        hash: location.hash,
      });
    }
  },
  component: function TaskRoute() {
    return <TaskScreen identifier={taskRoute.useParams().identifier} />;
  },
});

const routeTree = rootRoute.addChildren([
  setupRoute,
  signInRoute,
  signInLinkRoute,
  inviteRoute,
  emailUnsubscribeRoute,
  oauthConsentRoute,
  appRoute.addChildren([
    homeRoute,
    myTasksRoute.addChildren([
      myTasksAssignedRoute,
      myTasksListRoute("/my-tasks/created", "created"),
      myTasksListRoute("/my-tasks/subscribed", "subscribed"),
      myTasksListRoute("/my-tasks/activity", "activity"),
    ]),
    agentWorkRoute,
    inboxRoute,
    activityRoute,
    workspaceViewsRoute,
    outcomesRoute,
    outcomeRoute,
    initiativeRoute,
    milestoneRoute,
    teamsRoute,
    projectRoute.addChildren([
      teamViewRoute("/", "allTasks"),
      teamViewRoute("/active", "activeTasks"),
      teamViewRoute("/backlog", "backlog"),
      viewsRoute,
      teamMembersRoute,
    ]),
    legacyProjectRoute,
    taskRoute,
    settingsRoute.addChildren([
      preferencesRoute,
      notificationsRoute,
      securityAndAccessRoute,
      apiKeysRoute,
      workspaceSettingsRoute,
      membersRoute,
      workspaceSecurityRoute,
      oauthClientSettingsLayout.addChildren([
        oauthClientsRoute,
        oauthClientRoute,
        oauthClientApprovalRoute,
      ]),
      webhooksRoute,
      webhookRoute,
      githubRoute,
      agentsRoute,
      agentRoute,
      auditLogRoute,
      projectSettingsRoute,
      projectWebhookRoute,
      legacyProjectSettingsRoute,
      settingsIndexRoute,
      unknownSettingsRoute,
    ]),
  ]),
]);

export function createAppRouter(queryClient: QueryClient) {
  return createRouter({
    routeTree,
    parseSearch: (search) => ({
      ...defaultParseSearch(search),
      q: new URLSearchParams(search).get("q") ?? undefined,
    }),
    stringifySearch: ({ q, ...search }) => {
      const rest = defaultStringifySearch(search);
      if (typeof q !== "string") return rest;
      return `${rest ? `${rest}&` : "?"}q=${encodeURIComponent(q)}`;
    },
    context: { queryClient },
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
    defaultPendingComponent: Pending,
    defaultErrorComponent: RouteError,
    defaultNotFoundComponent: () => <NotFound />,
    scrollRestoration: true,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
