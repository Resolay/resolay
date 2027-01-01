import {
  accountSecurityPath,
  type Favorite,
  logoutRoute,
  moveFavoriteRoute,
  type Project,
} from "@resolay/schema";
import {
  QueryObserver,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  type AnyRouter,
  createLink,
  Link,
  Outlet,
  type ParsedLocation,
  useLocation,
  useMatch,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import {
  type ComponentProps,
  createContext,
  type MouseEvent,
  type ReactNode,
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  actorsQuery,
  api,
  instanceQuery,
  managesProject,
  meQuery,
  outcomeNoticesQuery,
  projectsQuery,
  totpQuery,
  unreadInboxBadgeQuery,
} from "../api.ts";
import { renewPushAtStart } from "../browser-push.ts";
import {
  favoritesQuery,
  followOtherTabs,
  useFavoriteChange,
} from "../favorites.ts";
import { changesQuery } from "../follow-changes.ts";
import { combineBadge } from "../inbox.ts";
import { UndoNotice } from "../screens/inbox.tsx";
import { LeaveTeam } from "../screens/leave-team.tsx";
import { SessionEndBanner } from "../screens/sign-in-again.tsx";
import { startOverInEveryTab } from "../session-tabs.ts";
import type { Written } from "../task-undo.ts";
import { teamSettingsSections } from "../team-settings-sections.ts";
import { showsTwoFactorBanner } from "../two-factor.ts";
import { Chevron } from "../ui/chevron.tsx";
import { Dialog, DialogTrigger, DrawerContent } from "../ui/dialog.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import {
  ActivityIcon,
  AgentsIcon,
  ComposeIcon,
  InboxIcon,
  MenuIcon,
  MyTasksIcon,
  OutcomeIcon,
  PrivateTeamIcon,
  SettingsIcon,
  TeamTile,
  ViewsIcon,
} from "../ui/icons.tsx";
import { KeystoneMark } from "../ui/keystone-mark.tsx";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu.tsx";
import { Banner } from "../ui/offline-banner.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { followUnsent } from "../unsent.ts";
import {
  CommandHost,
  useCommandHost,
  whenNothingHasFocus,
} from "./command-host.tsx";

declare module "@tanstack/react-router" {
  interface HistoryState {
    settingsEntry?: true;
  }
}

const accountSettingsEntry = {
  to: "/settings/account/preferences",
  state: { settingsEntry: true },
} as const;

const skipProps = {
  to: ".",
  hash: "main",
  activeOptions: { includeHash: true },
  onClick: focusMain,
  className:
    "fixed top-2 left-2 z-50 rounded-md border border-line bg-surface px-3 py-1.5 text-[13px] font-medium text-ink shadow-md not-focus-visible:pointer-events-none not-focus-visible:sr-only",
} as const;
function focusMain(event: MouseEvent) {
  event.preventDefault();
  const main = document.getElementById("main");
  if (!main) return;
  main.tabIndex = -1;
  main.focus();
}

export function AppShell({ children }: { children?: ReactNode }) {
  const { data: instance } = useSuspenseQuery(instanceQuery);
  const workspaceName = instance.workspaceName ?? "Resolay";
  const queryClient = useQueryClient();
  useEffect(() => followOtherTabs(queryClient), [queryClient]);
  useEffect(() => {
    void renewPushAtStart(queryClient);
    return new QueryObserver(queryClient, changesQuery).subscribe(() => {});
  }, [queryClient]);
  const inSettings =
    useMatch({
      from: "/app/settings",
      shouldThrow: false,
      select: () => true,
    }) ?? false;
  const backToApp = useLastPageOutsideSettings();
  const wide = useWideEnoughForTheSidebar();
  const router = useRouter();
  const locationKey = useLocation({
    select: (location) => location.state.__TSR_key,
  });
  const [entryKey, setEntryKey] = useState<string>();
  const showSettings = entryKey !== undefined && entryKey === locationKey;
  useLayoutEffect(
    () =>
      router.history.subscribe(({ action, location }) => {
        setEntryKey(
          action.type === "PUSH" &&
            location.state.settingsEntry &&
            !wideEnoughForTheSidebar.matches
            ? location.state.__TSR_key
            : undefined,
        );
      }),
    [router],
  );
  useLayoutEffect(() => {
    if (inSettings && showSettings) setEntryKey(undefined);
  }, [inSettings, showSettings]);
  return (
    <CommandHost>
      <FollowUnsent />
      <Link {...skipProps}>Skip to main content</Link>
      <div className={wide ? "flex" : undefined}>
        {wide ? (
          <aside className="sticky top-0 flex h-dvh w-rail shrink-0 flex-col border-line border-r">
            {inSettings ? (
              <SettingsNav backToApp={backToApp} />
            ) : (
              <WorkspaceSidebar
                workspaceName={workspaceName}
                actions={<ShellActions />}
              />
            )}
          </aside>
        ) : (
          <header className="sticky top-0 z-30 flex h-12 items-center gap-1 border-line border-b bg-surface px-2">
            {inSettings ? (
              <NavigationDrawer
                key="settings"
                title="Settings"
                settingsEntry={showSettings}
                trigger={
                  <button
                    type="button"
                    className="flex h-8 items-center gap-1 rounded-md px-2 text-[13px] font-semibold text-ink hover:bg-hover"
                  >
                    <Chevron className="rotate-90" />
                    Settings
                  </button>
                }
              >
                <SettingsNav backToApp={backToApp} />
              </NavigationDrawer>
            ) : (
              <>
                <NavigationDrawer
                  title={workspaceName}
                  trigger={
                    <button
                      type="button"
                      aria-label="Open navigation"
                      className="grid size-8 place-items-center rounded-md text-ink-muted hover:bg-hover hover:text-ink"
                    >
                      <MenuIcon />
                    </button>
                  }
                >
                  <WorkspaceSidebar workspaceName={workspaceName} />
                </NavigationDrawer>
                <span className="min-w-0 flex-1 truncate font-semibold">
                  {workspaceName}
                </span>
                <ShellActions />
              </>
            )}
          </header>
        )}
        <div className={wide ? "min-w-0 flex-1" : undefined}>
          <SessionEndBanner />
          <TwoFactorBanner />
          <main id="main" className="focus-visible:-outline-offset-2">
            {children ?? <Outlet />}
          </main>
        </div>
      </div>
    </CommandHost>
  );
}

function FollowUnsent() {
  const client = useQueryClient();
  const notice = useContext(UndoNotice);
  const record = useEffectEvent((written: Written) => {
    const { delegateId } = written.saved;
    void notice?.record({ delegateId }, Promise.resolve([written]));
  });
  useEffect(() => followUnsent(client, record), [client]);
  return null;
}

function TwoFactorBanner() {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: totp } = useQuery({
    ...totpQuery,
    enabled: me.breakGlass,
    refetchInterval: (query) =>
      showsTwoFactorBanner(me, query.state.data) ? 60_000 : false,
    refetchIntervalInBackground: false,
  });
  if (!showsTwoFactorBanner(me, totp)) return null;
  return (
    <Banner>
      Turn on two-factor authentication for this account.{" "}
      <Link to={accountSecurityPath} className="font-medium text-ink underline">
        Go to Security &amp; access
      </Link>
    </Banner>
  );
}

type AppPage = Pick<ParsedLocation, "href" | "pathname" | "search" | "hash">;

const home: AppPage = { href: "/", pathname: "/", search: {}, hash: "" };

function useLastPageOutsideSettings(): AppPage {
  const router = useRouter();
  const location = useRouterState({
    select: (state) => state.resolvedLocation,
  });
  const [lastOutside, setLastOutside] = useState(home);
  if (
    location !== undefined &&
    location.href !== lastOutside.href &&
    !isSettingsPage(router, location.pathname)
  ) {
    setLastOutside(location);
  }
  return lastOutside;
}

function isSettingsPage(router: AnyRouter, pathname: string): boolean {
  const [matched] = router.getMatchedRoutes(pathname);
  return matched.some((route) => route.id === "/app/settings");
}

const shellAction =
  "grid size-8 shrink-0 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-50";

function ShellActions() {
  const host = useCommandHost();
  return (
    <div className="flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        aria-label="Command menu"
        aria-keyshortcuts="Control+K Meta+K"
        title="Command menu (Ctrl K or ⌘ K)"
        onClick={host.openCommandMenu}
        className={shellAction}
      >
        <SearchIcon />
      </button>
      <button
        type="button"
        aria-label="Create new task"
        aria-keyshortcuts="C"
        title="Create new task (C)"
        disabled={!host.canCreate}
        onClick={() => host.openComposer()}
        className={shellAction}
      >
        <ComposeIcon />
      </button>
    </div>
  );
}

const wideEnoughForTheSidebar = window.matchMedia(
  "(min-width: 48rem) and (min-height: 30rem), (min-width: 48rem) and (pointer: fine)",
);

function onSidebarWidthChange(notify: () => void): () => void {
  wideEnoughForTheSidebar.addEventListener("change", notify);
  return () => wideEnoughForTheSidebar.removeEventListener("change", notify);
}

function useWideEnoughForTheSidebar(): boolean {
  return useSyncExternalStore(
    onSidebarWidthChange,
    () => wideEnoughForTheSidebar.matches,
  );
}

type Drawer =
  | { state: "open"; settingsEntry?: true }
  | { state: "closed"; focus: "trigger" | "page" };

const DrawerClose = createContext<(() => void) | null>(null);
const ReplaceSettingsEntry = createContext(false);

function NavigationDrawer({
  title,
  trigger,
  children,
  settingsEntry = false,
}: {
  title: string;
  trigger: ReactNode;
  children: ReactNode;
  settingsEntry?: boolean;
}) {
  const [drawer, setDrawer] = useState<Drawer>(
    settingsEntry
      ? { state: "open", settingsEntry: true }
      : { state: "closed", focus: "trigger" },
  );
  const router = useRouter();
  const focusOnResolve = useRef<() => void>(undefined);
  useEffect(() => () => focusOnResolve.current?.(), []);
  const open = drawer.state === "open";
  const closeForOverlay = () => setDrawer({ state: "closed", focus: "page" });

  function closeOnLinkChosen(event: MouseEvent<HTMLDivElement>) {
    if (
      event.target instanceof Element &&
      event.target.closest("a, [data-close-navigation]")
    ) {
      closeForOverlay();
      if (
        event.defaultPrevented &&
        event.target.closest('nav[aria-label="Settings"] a')
      ) {
        focusOnResolve.current?.();
        focusOnResolve.current = router.subscribe("onResolved", () => {
          focusOnResolve.current?.();
          focusOnResolve.current = undefined;
          whenNothingHasFocus();
        });
      }
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(opened) =>
        setDrawer(
          opened ? { state: "open" } : { state: "closed", focus: "trigger" },
        )
      }
    >
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DrawerContent
        title={title}
        onClick={closeOnLinkChosen}
        onOpenAutoFocus={(event) => {
          const content = event.currentTarget;
          if (!(content instanceof HTMLElement)) return;
          const nav = content.querySelector('nav[aria-label="Settings"]');
          const target =
            nav?.querySelector<HTMLElement>('[aria-current="page"]') ??
            nav?.querySelector<HTMLAnchorElement>("a");
          if (!target) return;
          event.preventDefault();
          target.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          if (drawer.state === "closed" && drawer.focus === "page") {
            event.preventDefault();
          }
        }}
      >
        <DrawerClose value={closeForOverlay}>
          <ReplaceSettingsEntry value={open && drawer.settingsEntry === true}>
            {children}
          </ReplaceSettingsEntry>
        </DrawerClose>
      </DrawerContent>
    </Dialog>
  );
}

function WorkspaceSidebar({
  workspaceName,
  actions = null,
}: {
  workspaceName: string;
  actions?: ReactNode;
}) {
  const { data: actors, isLoading: loadingActors } = useQuery(actorsQuery);
  const { data: favorites = [], isLoading: loadingFavorites } =
    useQuery(favoritesQuery);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
      <div className="flex items-center gap-1">
        <WorkspaceMenu workspaceName={workspaceName} />
        {actions}
      </div>
      <nav aria-label="Main" className="flex min-h-0 flex-1 flex-col gap-2">
        <div className="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto [scrollbar-gutter:stable]">
          <InboxLink />
          <MyTasksLink />
          <h2 className={sidebarHeading}>Workspace</h2>
          <Link
            to="/views/{-$id}"
            params={{ id: undefined }}
            search={{}}
            activeOptions={{ exact: true, includeSearch: false }}
            className={`${sidebarItem} [&>svg]:mx-px`}
          >
            <ViewsIcon />
            Views
          </Link>
          <Link
            to="/projects"
            search={{ team: undefined }}
            activeOptions={{ explicitUndefined: true }}
            className={sidebarItem}
          >
            <OutcomeIcon className="mx-px" />
            Projects
          </Link>
          {actors?.some(({ kind }) => kind === "agent") && (
            <Link to="/agents" className={sidebarItem}>
              <AgentsIcon />
              Agents
            </Link>
          )}
          {!loadingActors && (
            <Link
              to="/activity"
              activeOptions={{ exact: true, includeSearch: false }}
              className={sidebarItem}
            >
              <ActivityIcon />
              Activity
            </Link>
          )}
          {!loadingActors && !loadingFavorites && (
            <>
              <FavoritesNav favorites={favorites} />
              <ProjectNav />
            </>
          )}
        </div>
        <Link {...accountSettingsEntry} className={sidebarItem}>
          <SettingsIcon />
          Settings
        </Link>
      </nav>
    </div>
  );
}

function MyTasksLink() {
  const onAnyTab =
    useMatch({ from: "/app/my-tasks", shouldThrow: false }) !== undefined;
  return (
    <Link
      to="/my-tasks/assigned"
      aria-current={onAnyTab ? "page" : undefined}
      className={sidebarItem}
    >
      <MyTasksIcon />
      My tasks
    </Link>
  );
}

const sidebarHeading =
  "mt-4 flex h-7 shrink-0 items-center px-2 text-xs font-medium text-ink-muted";

const sidebarItem =
  "relative flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-[13px] font-medium text-ink-muted hover:bg-hover hover:text-ink aria-[current=page]:bg-tint aria-[current=page]:text-ink aria-[current=page]:before:absolute aria-[current=page]:before:inset-y-1.5 aria-[current=page]:before:left-0 aria-[current=page]:before:w-0.5 aria-[current=page]:before:rounded-full aria-[current=page]:before:bg-primary";

function InboxLink() {
  const { data: taskBadge = null } = useQuery(unreadInboxBadgeQuery);
  const { data: notices = [] } = useQuery(outcomeNoticesQuery);
  const badge = combineBadge(
    taskBadge,
    notices.filter(({ kind, readAt }) => kind === "mention" && readAt === null)
      .length,
  );
  return (
    <Link to="/inbox" className={sidebarItem}>
      <InboxIcon />
      Inbox{" "}
      {badge === null ? null : (
        <span className="ml-auto min-w-5 rounded-full bg-focus px-1.5 text-center text-[11px] font-semibold text-primary-ink tabular-nums">
          {badge}
          <span className="sr-only"> unread</span>
        </span>
      )}
    </Link>
  );
}

function useProjectsTeam(): string | undefined {
  return useMatch({
    from: "/app/projects",
    shouldThrow: false,
    select: (match) => match.search.team,
  });
}

function ProjectNav() {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const openKey = useMatch({
    from: "/app/teams/$key",
    shouldThrow: false,
    select: (match) => match.params.key,
  });
  const projectsKey = useProjectsTeam();
  const currentKey = openKey ?? projectsKey;
  const joined = projects.filter((project) => project.myRole !== null);
  const exploring = projects.filter(
    (project) => project.myRole === null && project.key === currentKey,
  );
  const [expanded, setExpanded] = useState(true);
  const groupId = useId();
  const host = useCommandHost();
  return (
    <>
      <div className="flex items-center">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={groupId}
          aria-current={
            !expanded && joined.some(({ key }) => key === projectsKey)
              ? "page"
              : undefined
          }
          onClick={() => setExpanded(!expanded)}
          className={`${sidebarHeading} ${currentBar} gap-1 rounded-md hover:bg-hover hover:text-ink`}
        >
          Teams
          <Chevron className={expanded ? "" : "-rotate-90"} />
        </button>
        {host.canCreateTeam && <CreateTeamButton />}
      </div>
      <div id={groupId} hidden={!expanded}>
        {joined.length === 0 ? (
          <p className="px-2 py-1 text-xs text-ink-muted">No teams yet</p>
        ) : (
          <TeamLinks teams={joined} currentKey={currentKey} />
        )}
        <Link
          to="/teams"
          activeOptions={{ exact: true }}
          className={sidebarItem}
        >
          Browse teams
        </Link>
      </div>
      {exploring.length === 0 ? null : (
        <>
          <h2 className={sidebarHeading}>Exploring</h2>
          <TeamLinks teams={exploring} currentKey={currentKey} />
        </>
      )}
    </>
  );
}

function CreateTeamButton() {
  const { openTeamCreate } = useCommandHost();
  return (
    <button
      type="button"
      aria-label="Create team"
      title="Create team"
      data-close-navigation
      onClick={openTeamCreate}
      className="ml-auto grid size-7 place-items-center rounded-md text-ink-muted hover:bg-hover hover:text-ink"
    >
      +
    </button>
  );
}

const currentBar =
  "relative aria-[current=page]:bg-tint aria-[current=page]:text-ink aria-[current=page]:before:absolute aria-[current=page]:before:inset-x-1.5 aria-[current=page]:before:bottom-0 aria-[current=page]:before:h-0.5 aria-[current=page]:before:rounded-full aria-[current=page]:before:bg-primary";

const rowAction = `${currentBar} grid size-7 shrink-0 place-items-center rounded-md text-ink-muted hover:bg-hover hover:text-ink`;

function useOpenTeam(): string | undefined {
  const path = useLocation({ select: ({ pathname }) => pathname });
  return /^\/teams\/([^/]+)(?!\/views\b)(?:\/|$)/.exec(path)?.[1];
}

const keepFocus = (row: HTMLElement | null) => () => {
  if (!row?.querySelector("[data-state=open]")) return;
  const near = [...(row.parentElement?.querySelectorAll("button") ?? [])];
  const at = near.findIndex((button) => row.contains(button));
  near.push(...near.splice(0, at).reverse());
  queueMicrotask(() => near.find((button) => button.isConnected)?.focus());
};

function FavoritesNav({ favorites }: { favorites: Favorite[] }) {
  const { error, mutate } = useFavoriteChange("order");
  const openTeam = `/teams/${useOpenTeam()}`;
  if (favorites.length === 0) return null;
  const rowOf = ({ id, name, path, ...favorite }: Favorite, at: number) => {
    const [above, below] = [favorites[at - 1]?.id, favorites[at + 1]?.id];
    const moves = {
      "Move up": above && { before: above },
      "Move down": below && { after: below },
    };
    return (
      <li key={id} ref={keepFocus} className="flex items-center gap-0.5">
        <Link
          to={path}
          activeOptions={{ exact: true, includeSearch: false }}
          aria-current={path === openTeam ? "page" : undefined}
          title={name}
          className={`${sidebarItem} min-w-0 flex-1`}
        >
          <span className="grid size-4.5 shrink-0 place-items-center">
            {favorite.type === "team" && <TeamTile name={name} />}
            {favorite.type === "view" && <ViewsIcon />}
            {favorite.type === "outcome" && <OutcomeIcon />}
            {favorite.status && <StatusDot status={favorite.status} />}
          </span>
          <bdi className="truncate">{name}</bdi>
          {favorite.archivedAt && (
            <span className="ml-auto text-xs">Archived</span>
          )}
        </Link>
        <Menu>
          <MenuTrigger
            aria-label={`${name} ${favorite.type === "team" ? "favorite actions" : "actions"}`}
            className={rowAction}
          >
            ⋯
          </MenuTrigger>
          <MenuContent align="end">
            {Object.entries(moves).map(([label, body]) => (
              <MenuItem
                key={label}
                disabled={!body}
                onSelect={() =>
                  body &&
                  mutate(() =>
                    api.request(moveFavoriteRoute, { params: { id }, body }),
                  )
                }
              >
                {label}
              </MenuItem>
            ))}
          </MenuContent>
        </Menu>
      </li>
    );
  };
  return (
    <>
      <h2 className={sidebarHeading}>Favorites</h2>
      <ErrorAlert error={error} />
      <ul aria-label="Favorites" className="grid grid-cols-1 gap-px">
        {favorites.map(rowOf)}
      </ul>
    </>
  );
}

function TeamLinks({
  teams,
  currentKey,
}: {
  teams: Project[];
  currentKey: string | undefined;
}) {
  const openTeam = useOpenTeam();
  const viewsKey = useMatch({
    from: "/app/teams/$key/views/{-$id}",
    shouldThrow: false,
    select: (match) => match.params.key,
  });
  const projectsKey = useProjectsTeam();
  const listId = useId();
  const currentId = teams.find(({ key }) => key === currentKey)?.id;
  const [seenId, setSeenId] = useState<Project["id"]>();
  const [expandedIds, setExpandedIds] = useState<Project["id"][]>([]);
  if (currentId !== seenId) {
    setSeenId(currentId);
    if (currentId && !expandedIds.includes(currentId))
      setExpandedIds([...expandedIds, currentId]);
  }
  return (
    <ul className="grid grid-cols-1 gap-px">
      {teams.map((project) => {
        const { id, key, name } = project;
        const expanded = expandedIds.includes(id);
        const pagesId = `${listId}-${id}`;
        return (
          <li key={id} className="grid grid-cols-1 gap-px">
            <div className="flex items-center gap-0.5">
              <Link
                to="/teams/$key"
                params={{ key }}
                activeOptions={{ exact: true, includeSearch: false }}
                aria-current={key === openTeam ? "page" : undefined}
                title={privateTeamTitle(project)}
                className={`${sidebarItem} min-w-0 flex-1`}
              >
                <ProjectName project={project} />
              </Link>
              <button
                type="button"
                aria-label={`${name} pages`}
                aria-expanded={expanded}
                aria-controls={pagesId}
                aria-current={
                  !expanded && key === projectsKey ? "page" : undefined
                }
                onClick={() =>
                  setExpandedIds(
                    expanded
                      ? expandedIds.filter((other) => other !== id)
                      : [...expandedIds, id],
                  )
                }
                className={rowAction}
              >
                <Chevron className={expanded ? "" : "-rotate-90"} />
              </button>
              <LeaveTeam
                team={project}
                sidebar={{
                  className: rowAction,
                  current: !expanded && key === viewsKey,
                }}
              />
            </div>
            {expanded && (
              <ul
                id={pagesId}
                aria-label={name}
                className="ml-4 grid grid-cols-1 gap-px"
              >
                <li>
                  <Link
                    to="/projects"
                    search={{ team: key }}
                    className={sidebarItem}
                  >
                    <OutcomeIcon className="mx-px" />
                    Projects
                  </Link>
                </li>
                <li>
                  <Link
                    to="/teams/$key/views/{-$id}"
                    params={{ key, id: undefined }}
                    activeOptions={{ includeSearch: false }}
                    className={`${sidebarItem} [&>svg]:mx-px`}
                  >
                    <ViewsIcon />
                    Views
                  </Link>
                </li>
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function privateTeamTitle(project: Project): string | undefined {
  return project.visibility === "private" ? "Private team" : undefined;
}

function ProjectName({ project }: { project: Project }) {
  return (
    <>
      <TeamTile name={project.name} />
      <bdi className="truncate">{project.name}</bdi>
      {project.visibility === "private" ? <PrivateTeamIcon /> : null}
    </>
  );
}

const TeamSettingsLink = createLink((props: ComponentProps<"a">) => (
  <a {...props} aria-current="false" />
));

const teamPages = Object.entries(teamSettingsSections);

function SettingsNav({ backToApp }: { backToApp: AppPage }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const managed = projects.filter((project) => managesProject(project, me));
  const owner = me.workspaceRole === "owner";
  const { canCreateTeam } = useCommandHost();
  const replace = useContext(ReplaceSettingsEntry);
  const pageLink = { className: sidebarItem, replace };
  const pathname = useLocation({ select: (location) => location.pathname });
  const [, openTeam, openSection = "general"] =
    /^\/teams\/([^/]+)\/settings(?:\/([^/]+))?/i.exec(pathname) ?? [];
  const list = useRef<HTMLDivElement>(null);
  const revealed = useRef("");
  useLayoutEffect(() => {
    if (revealed.current === pathname) return;
    const scroll = list.current;
    const current = scroll?.querySelector('[aria-current="page"]');
    if (!scroll || !current) return;
    revealed.current = pathname;
    const bounds = scroll.getBoundingClientRect();
    const section =
      replace && openTeam ? current.closest("ul")?.parentElement : null;
    const link = (section ?? current).getBoundingClientRect();
    if (link.top < bounds.top) scroll.scrollTop += link.top - bounds.top;
    else if (link.bottom > bounds.bottom)
      scroll.scrollTop += section
        ? link.top - bounds.top
        : link.bottom - bounds.bottom;
  });
  return (
    <nav
      aria-label="Settings"
      className="flex min-h-0 flex-1 flex-col gap-px p-2"
    >
      <Link
        to={backToApp.pathname}
        search={backToApp.search}
        hash={backToApp.hash}
        activeOptions={{ exact: true }}
        className={sidebarItem}
      >
        <Chevron className="rotate-90" />
        Back to app
      </Link>
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto">
        <SettingsSection title="Account">
          <li>
            <Link to="/settings/account/preferences" {...pageLink}>
              Preferences
            </Link>
          </li>
          <li>
            <Link to="/settings/account/notifications" {...pageLink}>
              Notifications
            </Link>
          </li>
          <li>
            <Link to="/settings/account/security" {...pageLink}>
              Security &amp; access
            </Link>
          </li>
          <li>
            <Link to="/settings/account/api-keys" {...pageLink}>
              API keys
            </Link>
          </li>
        </SettingsSection>
        {me.role === "admin" ? (
          <SettingsSection title="Administration">
            <li>
              <Link to="/settings/admin/workspace" {...pageLink}>
                Workspace
              </Link>
            </li>
            <li>
              <Link to="/settings/admin/members" {...pageLink}>
                Members
              </Link>
            </li>
            {owner ? (
              <li>
                <Link to="/settings/admin/security" {...pageLink}>
                  Security
                </Link>
              </li>
            ) : null}
            <li>
              <Link to="/settings/admin/agents" {...pageLink}>
                Agents
              </Link>
            </li>
            <li>
              <Link to="/settings/admin/webhooks" {...pageLink}>
                Webhooks
              </Link>
            </li>
            <li>
              <Link to="/settings/admin/github" {...pageLink}>
                GitHub
              </Link>
            </li>
            {owner ? (
              <>
                <li>
                  <Link to="/settings/admin/oauth-clients" {...pageLink}>
                    OAuth clients
                  </Link>
                </li>
                <li>
                  <Link to="/settings/admin/audit-log" {...pageLink}>
                    Audit log
                  </Link>
                </li>
              </>
            ) : null}
          </SettingsSection>
        ) : null}
        {managed.length > 0 || canCreateTeam ? (
          <SettingsSection
            title="Your teams"
            action={canCreateTeam && <CreateTeamButton />}
          >
            {managed.map((project) => (
              <li key={project.id}>
                <TeamSettingsLink
                  to="/teams/$key/settings/{-$section}"
                  params={{ key: project.key, section: "general" }}
                  title={privateTeamTitle(project)}
                  {...pageLink}
                >
                  <ProjectName project={project} />
                </TeamSettingsLink>
                {openTeam === project.key && (
                  <ul
                    aria-label={project.name}
                    className="ml-4 grid grid-cols-1 gap-px"
                  >
                    {teamPages.map(([section, title]) => (
                      <li key={section}>
                        <Link
                          to="/teams/$key/settings/{-$section}"
                          params={{ key: project.key, section }}
                          aria-current={
                            section === openSection ? "page" : undefined
                          }
                          {...pageLink}
                        >
                          {title}
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </SettingsSection>
        ) : null}
      </div>
    </nav>
  );
}

function SettingsSection({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  const heading = useId();
  return (
    <>
      <div className="flex items-end">
        <h2 id={heading} className={sidebarHeading}>
          {title}
        </h2>
        {action}
      </div>
      <ul aria-labelledby={heading} className="grid grid-cols-1 gap-px">
        {children}
      </ul>
    </>
  );
}

function WorkspaceMenu({ workspaceName }: { workspaceName: string }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const host = useCommandHost();
  const closeDrawer = useContext(DrawerClose);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openingHelp = useRef(false);
  const signOut = useMutation({
    mutationFn: () => api.request(logoutRoute),
    onSuccess: () => startOverInEveryTab("/sign-in"),
  });
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 text-[13px] font-semibold text-ink hover:bg-hover"
        >
          <span className="min-w-0 flex-1 truncate text-left">
            {workspaceName}
          </span>
          <Chevron />
        </button>
      </MenuTrigger>
      <MenuContent
        align="start"
        onCloseAutoFocus={(event) => {
          if (!openingHelp.current) return;
          openingHelp.current = false;
          event.preventDefault();
          const opener = closeDrawer
            ? document.querySelector<HTMLElement>(
                'button[aria-label="Open navigation"]',
              )
            : triggerRef.current;
          closeDrawer?.();
          host.openShortcutHelp(opener);
        }}
      >
        <MenuLabel className="flex items-center gap-1 px-2 pt-1.5 font-semibold tracking-tight text-ink">
          <KeystoneMark className="size-4.5 shrink-0" />
          Resolay
        </MenuLabel>
        <MenuLabel className="truncate px-2 pt-1.5 text-xs font-medium text-ink">
          {me.displayName}
        </MenuLabel>
        <MenuLabel>{me.email}</MenuLabel>
        <MenuSeparator />
        <MenuItem asChild>
          <Link {...accountSettingsEntry}>Settings</Link>
        </MenuItem>
        <MenuItem
          onSelect={() => {
            openingHelp.current = true;
          }}
        >
          Keyboard shortcuts
        </MenuItem>
        <MenuSeparator />
        <MenuItem onSelect={() => signOut.mutate()}>Sign out</MenuItem>
      </MenuContent>
    </Menu>
  );
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className="size-4">
      <circle
        cx="7"
        cy="7"
        r="4.25"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="m10.25 10.25 3 3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}
