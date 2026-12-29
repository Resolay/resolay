import { accountSecurityPath, type ProjectId } from "@resolay/schema";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import {
  Link,
  useLocation,
  useNavigate,
  useParams,
  useRouter,
} from "@tanstack/react-router";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  actorsQuery,
  meQuery,
  networkFailures,
  outcomesQuery,
  projectsQuery,
  viewsQuery,
  workspaceQuery,
} from "../api.ts";
import { setAppearance } from "../appearance.ts";
import { type Command, type CommandGroup, mergedByLabel } from "../commands.ts";
import type { ComposeContext } from "../compose-draft.ts";
import {
  type CommandNotice,
  UndoNotice,
  useInboxUndo,
} from "../screens/inbox.tsx";
import { currentSession, onSessionChange } from "../session-tabs.ts";
import {
  goToChordOf,
  setSingleKeyShortcuts,
  shellKeyOf,
  singleKeyShortcutsOn,
} from "../shell-keys.ts";
import { filtersFromSearch, forReader, startOf } from "../task-filters.ts";
import { duplicateNames } from "../team-actors.ts";
import { Button, buttonStyles } from "../ui/button.tsx";
import { Chevron } from "../ui/chevron.tsx";
import { CommandPalette } from "../ui/command-palette.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { ComposeIcon, MenuIcon, TeamTile } from "../ui/icons.tsx";
import { ShortcutHelpDialog } from "../ui/shortcut-help.tsx";
import { TaskComposeDialog, useTemplates } from "../ui/task-compose-dialog.tsx";
import { entryOf, saveRow } from "../ui/use-return-focus.ts";
import { OutcomeCreateDialog } from "./outcome-create-dialog.tsx";
import { TeamCreateDialog } from "./team-create-dialog.tsx";

type Overlay =
  | { kind: "closed" }
  | { kind: "commandMenu" }
  | { kind: "shortcutHelp" }
  | { kind: "outcomeCreate"; teamId: ProjectId | undefined }
  | { kind: "teamCreate" }
  | { kind: "composer" | "template"; context: ComposeContext | null };

type PageCommand = Omit<Command, "icon" | "run"> & {
  run: (invoker: HTMLElement | null) => void | Promise<void>;
};

type PageCommands = {
  group: string;
  commands: (invoker: HTMLElement | null) => PageCommand[];
};

type Closing =
  | { kind: "dismissed" }
  | { kind: "ranPageCommand"; run: PageCommand["run"] }
  | { kind: "navigated"; navigate: () => Promise<void> };

const dismissed: Closing = { kind: "dismissed" };

type Host = {
  canCreate: boolean;
  canCreateTeam: boolean;
  openCommandMenu: () => void;
  openShortcutHelp: (opener?: HTMLElement | null) => void;
  openOutcomeCreate: (teamId?: ProjectId) => void;
  openTeamCreate: () => void;
  openComposer: (context?: ComposeContext) => void;
  addPageCommands: (entry: PageCommands) => () => void;
  addComposeProject: (context: () => ComposeContext) => () => void;
  reportRefusal: (text: string | null) => void;
  announce: (text: string, visible?: boolean) => void;
};

const HostContext = createContext<Host | null>(null);
const noticeStyle =
  "fixed left-1/2 z-40 flex w-max max-w-[calc(100vw-1rem)] -translate-x-1/2 items-center gap-3 not-empty:rounded-lg not-empty:border not-empty:border-line not-empty:bg-surface not-empty:py-1 not-empty:pr-1 not-empty:pl-3 not-empty:text-[13px] not-empty:shadow-lg";

export function useCommandHost(): Host {
  const host = useContext(HostContext);
  if (host === null) throw new Error("useCommandHost needs a CommandHost");
  return host;
}

export function usePageCommands(
  group: string,
  commands: PageCommands["commands"],
) {
  const { addPageCommands } = useCommandHost();
  const latest = useRef(commands);
  useLayoutEffect(() => {
    latest.current = commands;
  });
  useEffect(
    () =>
      addPageCommands({ group, commands: (opener) => latest.current(opener) }),
    [addPageCommands, group],
  );
}

export function useComposeProject(id?: ProjectId, start?: ComposeContext) {
  const { addComposeProject } = useCommandHost();
  const active = id !== undefined || start !== undefined;
  const latest = useRef(start);
  useLayoutEffect(() => {
    latest.current = start;
  });
  useEffect(
    () =>
      active
        ? addComposeProject(
            () => latest.current ?? (id ? { projectId: id } : {}),
          )
        : undefined,
    [active, addComposeProject, id],
  );
}

export const pageHeading = () => document.querySelector<HTMLElement>("main h1");

export function focusPageHeading() {
  const heading = pageHeading();
  if (heading === null) return;
  heading.tabIndex = -1;
  heading.focus();
}

let inputVersion = 0;
let focusInputVersion = 0;
for (const type of ["pointerdown", "keydown"]) {
  globalThis.addEventListener?.(
    type,
    (event) => {
      if (event.isTrusted) inputVersion += 1;
    },
    { capture: true, passive: true },
  );
}
globalThis.addEventListener?.(
  "focusin",
  () => {
    focusInputVersion = inputVersion;
  },
  { capture: true },
);

export function watchFocus() {
  const version = inputVersion;
  return () => focusInputVersion <= version;
}

export function focusTeam(key: string, fallback?: HTMLElement | null) {
  setTimeout(() => {
    const focused = document.activeElement;
    if (
      focused !== document.body &&
      focused !== pageHeading() &&
      focused !== fallback
    )
      return;
    const name = document.querySelector<HTMLElement>(
      `main [data-team="${key}"]`,
    );
    if (name) name.focus();
    else if (fallback?.isConnected) fallback.focus();
    else focusPageHeading();
  });
}

function focusAfterDismissal(invoker: HTMLElement | null) {
  if (invoker === null) return;
  if (invoker.isConnected) invoker.focus();
  else focusPageHeading();
}

export function whenNothingHasFocus(focus = focusPageHeading) {
  let moved = false;
  const onFocus = () => {
    moved = true;
  };
  document.addEventListener("focusin", onFocus, { once: true });
  requestAnimationFrame(() => {
    document.removeEventListener("focusin", onFocus);
    if (!moved && document.activeElement === document.body) focus();
  });
}

export function CommandHost({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const router = useRouter();
  const routeKey = useParams({ strict: false, select: (params) => params.key });
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const { data: me } = useSuspenseQuery(meQuery);
  const isAdmin = me.role === "admin";
  const { data: workspace } = useQuery({
    ...workspaceQuery,
    enabled: !isAdmin,
  });
  const [overlay, setOverlay] = useState<Overlay>({ kind: "closed" });
  const href = useLocation({ select: (location) => location.href });
  const lastHref = useRef(href);
  const [message, setMessage] = useState<CommandNotice | null>(null);
  const [refusal, reportRefusal] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState<{
    text: string;
    visible: boolean;
  } | null>(null);
  useEffect(() => {
    if (!announcement) return;
    const timer = setTimeout(setAnnouncement, 8000, null);
    return () => clearTimeout(timer);
  }, [announcement]);
  const visibleAnnouncement = announcement?.visible ? announcement.text : null;
  const dismissRefusal = () => reportRefusal(null);
  const notice = useRef<HTMLDivElement>(null);
  const undo = useInboxUndo(message, setMessage);
  const shownMessage = undo.visible;
  useEffect(
    () =>
      onSessionChange(() => {
        if (!currentSession().ended) reportRefusal(null);
      }),
    [],
  );
  useEffect(() => {
    if (!refusal) return;
    const timer = setTimeout(reportRefusal, 8000, null);
    return () => clearTimeout(timer);
  }, [refusal]);
  useEffect(() => {
    if (!shownMessage) return;
    const timer = setInterval(() => {
      const held =
        typeof shownMessage === "string"
          ? ":hover, :focus-within"
          : ":focus-within";
      if (!notice.current?.matches(held)) setMessage(null);
    }, 8000);
    return () => clearInterval(timer);
  }, [shownMessage]);
  const { data: views = [] } = useQuery({
    ...viewsQuery(),
    enabled: overlay.kind === "commandMenu",
  });
  const outcomes = useQuery({
    ...outcomesQuery(me.id),
    enabled: overlay.kind === "commandMenu",
  });
  const { data: actors = [] } = useQuery({
    ...actorsQuery,
    enabled: overlay.kind === "commandMenu",
  });
  const current = useRef(overlay);
  const goToChord = useRef<number | null>(null);
  const invoker = useRef<HTMLElement | null>(null);
  const closing = useRef<Closing | null>(null);
  const pageCommands = useRef(new Set<PageCommands>());
  const composeProjects = useRef(new Set<() => ComposeContext>());
  const canCreate = projects.length > 0;
  const templates: Command[] = [];
  if (useTemplates(overlay.kind === "commandMenu", pageContext()))
    templates.push({
      id: "from-template",
      label: "New task from template…",
      icon: <ComposeIcon />,
      run: () => show({ kind: "template", context: pageContext() }),
    });
  const canCreateTeam = isAdmin || workspace?.teamCreation === "everyone";

  function show(next: Overlay, opener?: HTMLElement | null) {
    goToChord.current = null;
    if (current.current.kind === "closed") {
      const focused = opener === undefined ? document.activeElement : opener;
      if (focused instanceof HTMLElement && focused !== document.body)
        invoker.current = focused;
      else if (closing.current === null) invoker.current = null;
      closing.current = null;
    }
    current.current = next;
    setOverlay(next);
  }

  function close(how: Closing = dismissed) {
    closing.current = how;
    current.current = { kind: "closed" };
    setOverlay(current.current);
  }

  useEffect(() => {
    if (lastHref.current === href) return;
    lastHref.current = href;
    if (current.current.kind !== "commandMenu") return;
    closing.current = dismissed;
    current.current = { kind: "closed" };
    setOverlay(current.current);
  }, [href]);

  async function settleFocus(event: Event) {
    const restore = !event.defaultPrevented;
    event.preventDefault();
    const how = closing.current;
    if (current.current.kind !== "closed" || how === null) return;
    closing.current = null;
    const opener = invoker.current;
    switch (how.kind) {
      case "dismissed":
        if (restore) focusAfterDismissal(opener);
        return;
      case "ranPageCommand":
        await how.run(opener);
        whenNothingHasFocus(() => focusAfterDismissal(opener));
        return;
      case "navigated":
        await how.navigate();
        whenNothingHasFocus(focusPageHeading);
        return;
    }
  }

  function pageContext(): ComposeContext | null {
    const { pathname, search } = router.state.location;
    const path = pathname.replace(/\/+$/, "");
    if (path === "/my-tasks/assigned") return { start: { assigneeId: me.id } };
    const registered = [...composeProjects.current].at(-1)?.();
    const [, { key }] = router.getMatchedRoutes(path);
    const id = router.options.context?.queryClient
      .getQueryData(projectsQuery.queryKey)
      ?.find((project) => project.key === key)?.id;
    if (id && id !== registered?.projectId) {
      const start = /^\/teams\/[^/]+(?:\/(?:active|backlog))?$/.test(path)
        ? startOf(forReader(filtersFromSearch(search), me.id))
        : undefined;
      return { projectId: id, start };
    }
    return registered ?? null;
  }

  const pageTeam = projects.find(
    ({ id, key }) => key === routeKey || id === pageContext()?.projectId,
  );
  function searchTeam() {
    const joined = projects.filter(({ myRole }) => myRole !== null);
    return pageTeam ?? (joined.length === 1 ? joined[0] : undefined);
  }
  const team = searchTeam();

  const [host] = useState<Omit<Host, "canCreate" | "canCreateTeam">>(() => ({
    reportRefusal,
    announce: (text, visible = false) => setAnnouncement({ text, visible }),
    openCommandMenu: () => show({ kind: "commandMenu" }),
    openShortcutHelp: (opener) => show({ kind: "shortcutHelp" }, opener),
    openOutcomeCreate: (teamId) =>
      show({
        kind: "outcomeCreate",
        teamId: teamId ?? pageContext()?.projectId,
      }),
    openTeamCreate: () => show({ kind: "teamCreate" }),
    openComposer: (context) =>
      show({ kind: "composer", context: context ?? pageContext() }),
    addPageCommands: (entry) => {
      pageCommands.current.add(entry);
      return () => pageCommands.current.delete(entry);
    },
    addComposeProject: (context) => {
      composeProjects.current.add(context);
      return () => composeProjects.current.delete(context);
    },
  }));

  const value = useMemo(
    () => ({ ...host, canCreate, canCreateTeam }),
    [host, canCreate, canCreateTeam],
  );

  const closeAndNavigate = (go: () => Promise<void>) => {
    const row = (
      current.current.kind === "closed"
        ? document.activeElement
        : invoker.current
    )?.closest<HTMLAnchorElement>("a[data-row]");
    const identifier = row?.pathname.split("/").pop();
    if (identifier) saveRow(entryOf(router.state.location), identifier);
    if (current.current.kind === "closed")
      return void go().then(() => whenNothingHasFocus(focusPageHeading));
    close({ kind: "navigated", navigate: go });
  };

  const onGlobalKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (current.current.kind !== "closed") {
      goToChord.current = null;
      return;
    }
    const chord = goToChordOf(
      event,
      goToChord.current,
      Date.now(),
      singleKeyShortcutsOn,
      pageTeam !== undefined,
    );
    goToChord.current = chord.state;
    if (chord.kind !== "ignored") {
      event.preventDefault();
      if (chord.kind === "completed") {
        event.stopImmediatePropagation();
        const href =
          chord.destination &&
          {
            inbox: "/inbox",
            myTasks: "/my-tasks/assigned",
            active: pageTeam ? `/teams/${pageTeam.key}/active` : undefined,
            backlog: pageTeam ? `/teams/${pageTeam.key}/backlog` : undefined,
            projects: "/projects",
            settings: "/settings/account/notifications",
          }[chord.destination];
        if (href) closeAndNavigate(() => navigate({ href }));
      }
      return;
    }
    const key = shellKeyOf(event, singleKeyShortcutsOn);
    if (key !== "commandMenu" && key !== "createTask" && key !== "shortcutHelp")
      return;
    if (key === "createTask" && !canCreate) return;
    event.preventDefault();
    if (key === "commandMenu") host.openCommandMenu();
    else if (key === "shortcutHelp") host.openShortcutHelp();
    else host.openComposer();
  });

  useEffect(() => {
    window.addEventListener("keydown", onGlobalKeyDown, true);
    return () => window.removeEventListener("keydown", onGlobalKeyDown, true);
  }, []);

  const jump = (id: string, label: string, href: string): Command => ({
    id,
    label,
    icon: <Chevron className="-rotate-90" />,
    run: () => closeAndNavigate(() => navigate({ href })),
  });
  const duplicates = duplicateNames(actors);
  const people = team
    ? actors.map(({ id, displayName, handle }) => {
        const alias = duplicates.has(displayName) ? ` @${handle}` : "";
        const label = `Tasks of ${displayName}${alias} in ${team.name}`;
        const href = `/teams/${team.key}?holder=${id}&view=list`;
        return { ...jump(id, label, href), teamIds: [team.id] };
      })
    : [];

  const viewCommands = projects
    .filter(({ myRole }) => myRole !== null)
    .flatMap(({ id: teamId, key }) =>
      views
        .filter((view) => view.teamId === teamId)
        .map(({ id, name }) => ({
          id,
          label: `Go to view: ${name}`,
          teamIds: [teamId],
          icon: <Chevron className="-rotate-90" />,
          run: () => {
            const params = { key, id };
            const to = "/teams/$key/views/{-$id}";
            closeAndNavigate(() => navigate({ to, params }));
          },
        })),
    );

  function commandGroups(online: boolean): CommandGroup[] {
    const shortcutsOn = singleKeyShortcutsOn();
    const goTo = (
      id: string,
      page: string,
      href: string,
      shortcut?: string,
      teamIds?: ProjectId[],
    ) => ({
      id,
      label: `Go to ${page}`,
      icon: <Chevron className="-rotate-90" />,
      ...(shortcutsOn && shortcut ? { shortcut } : {}),
      ...(teamIds === undefined ? {} : { teamIds }),
      run: () => closeAndNavigate(() => navigate({ href })),
    });
    const rank = ({ label }: CommandGroup) =>
      Number(label === "Relations") - Number(label === "Selected tasks");
    const first = ({ id }: Command) => Number(id === "rename");
    const fromPage = mergedByLabel(
      [...pageCommands.current].map(({ group, commands }) => ({
        label: group,
        commands: commands(invoker.current).map((command) => ({
          ...command,
          icon: <MenuIcon />,
          run: () => close({ kind: "ranPageCommand", run: command.run }),
        })),
      })),
    ).sort((a, b) => rank(a) - rank(b));
    for (const group of fromPage) {
      if (!online)
        group.commands = group.commands.filter(
          (command) => command.worksOffline,
        );
      group.commands.sort((a, b) => first(b) - first(a));
    }
    const navigation = [
      goTo("inbox", "Inbox", "/inbox", "G I"),
      goTo("my-tasks", "My tasks", "/my-tasks/assigned", "G M"),
      ...(pageTeam
        ? (["active", "backlog"] as const).map((page) =>
            goTo(
              `team-${page}-${pageTeam.id}`,
              `${page === "active" ? "Active" : "Backlog"} in ${pageTeam.name}`,
              `/teams/${pageTeam.key}/${page}`,
              page === "active" ? "G A" : "G B",
              [pageTeam.id],
            ),
          )
        : []),
      goTo("settings", "Settings", "/settings/account/notifications", "G S"),
    ];
    return [
      ...fromPage,
      {
        label: "Create",
        commands: [
          ...(online && canCreate
            ? [
                {
                  id: "create-task",
                  label: "Create new task",
                  icon: <ComposeIcon />,
                  ...(shortcutsOn ? { shortcut: "C" } : {}),
                  run: () => host.openComposer(),
                },
              ]
            : []),
          ...(online && canCreateTeam
            ? [
                {
                  id: "create-team",
                  label: "Create team",
                  icon: <ComposeIcon />,
                  run: () => host.openTeamCreate(),
                },
              ]
            : []),
        ],
      },
      {
        label: "Navigate",
        commands: [
          ...navigation,
          goTo("agents", "Agents", "/agents"),
          goTo("activity", "Activity", "/activity"),
          ...projects.map((project) => ({
            id: `project-${project.id}`,
            label: `Go to ${project.name}`,
            teamIds: [project.id],
            icon: <TeamTile name={project.name} />,
            run: () =>
              closeAndNavigate(() =>
                navigate({
                  to: "/teams/$key",
                  params: { key: project.key },
                }),
              ),
          })),
        ],
      },
      {
        label: "Find a page or setting",
        searchOnly: true,
        commands: [
          ...["System", "Light", "Dark"].map((name) => ({
            id: name,
            label: `Appearance: ${name === "System" ? "Same as the system" : name}${document.documentElement.dataset.appearance === name.toLowerCase() ? " (current)" : ""}`,
            keywords: "theme",
            icon: <MenuIcon />,
            run: () =>
              close({
                kind: "ranPageCommand",
                run: () => void setAppearance(name.toLowerCase()),
              }),
          })),
          ...projects.map(({ id, key, name }) => {
            const href = `/teams/${key}/views`;
            return {
              ...goTo(`team-views-${id}`, `Views of ${name}`, href),
              teamIds: [id],
            };
          }),
          goTo("waiting", "Waiting for you", "/my-tasks/assigned#waiting"),
          goTo("browse", "Browse teams", "/teams"),
          goTo("prefs", "Preferences", "/settings/account/preferences"),
          goTo("notify", "Notifications", "/settings/account/notifications"),
          goTo("security", "Security & access", accountSecurityPath),
          goTo("keys", "API keys", "/settings/account/api-keys"),
        ],
      },
      {
        label: "Shortcuts",
        commands: [
          {
            id: "keyboard-shortcuts",
            label: "Keyboard shortcuts",
            icon: <MenuIcon />,
            ...(shortcutsOn ? { shortcut: "?" } : {}),
            run: () => host.openShortcutHelp(),
          },
          {
            id: "single-key-shortcuts",
            label: shortcutsOn
              ? "Turn off single-key shortcuts"
              : "Turn on single-key shortcuts",
            note: "Applies to this browser only.",
            icon: <MenuIcon />,
            run: () => {
              setSingleKeyShortcuts(!shortcutsOn);
              close();
            },
          },
        ],
      },
      {
        label: "Projects",
        afterTasks: true,
        commands: [
          ...(online && canCreate
            ? [
                {
                  id: "create-project",
                  label: "Create project",
                  icon: <ComposeIcon />,
                  run: () => host.openOutcomeCreate(),
                },
              ]
            : []),
          goTo("projects", "Projects", "/projects", "G P"),
        ],
      },
    ];
  }

  return (
    <HostContext value={value}>
      <UndoNotice value={undo.context}>
        {children}
        <span role="status" className="sr-only">
          {visibleAnnouncement ? null : announcement?.text}
        </span>
        <div ref={notice} role="status" className={`${noticeStyle} top-4`}>
          {visibleAnnouncement ??
            (shownMessage &&
              (typeof shownMessage === "string"
                ? `${shownMessage} created`
                : `${shownMessage.step.done}${shownMessage.error ? `. ${shownMessage.error}` : ""}`))}
          {visibleAnnouncement ? null : typeof shownMessage === "string" ? (
            <Link
              className={`${buttonStyles("ghost")} any-pointer-coarse:h-11`}
              to="/tasks/$identifier"
              params={{ identifier: shownMessage }}
              onClick={async (e) => {
                if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                setMessage(null);
                await navigate({ href: e.currentTarget.pathname });
                whenNothingHasFocus(focusPageHeading);
              }}
            >
              Open
            </Link>
          ) : shownMessage && !shownMessage.step.problem ? (
            <Button
              variant="ghost"
              className="any-pointer-coarse:h-11"
              disabled={
                shownMessage.step.sent ||
                (shownMessage.step.onlineOnly && !undo.online)
              }
              onClick={() => undo.takeBack(shownMessage.step)}
            >
              {shownMessage.step.undoLabel ?? "Undo"}
            </Button>
          ) : null}
        </div>
        <div role="alert" className={`${noticeStyle} bottom-4 empty:hidden`}>
          {refusal}
          {refusal && <Button onClick={dismissRefusal}>Dismiss</Button>}
        </div>
      </UndoNotice>
      <Dialog
        open={overlay.kind !== "closed"}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        {overlay.kind === "commandMenu" ? (
          <CommandPalette
            groups={commandGroups}
            views={viewCommands}
            outcomes={
              !outcomes.isError || networkFailures.has(outcomes.error)
                ? outcomes.data?.map(({ id, name, teams }) => ({
                    ...jump(id, `Go to project: ${name}`, `/project/${id}`),
                    teamIds: teams.map(({ id }) => id),
                  }))
                : undefined
            }
            people={people}
            templates={templates}
            teamKey={team?.key}
            onOpenTask={(identifier, commentId) =>
              closeAndNavigate(() =>
                navigate({
                  to: "/tasks/$identifier",
                  params: { identifier },
                  ...(commentId && {
                    hash: `comment-${commentId}`,
                    hashScrollIntoView: false,
                    state: (previous) => ({
                      commentVisit: (previous.commentVisit ?? 0) + 1,
                    }),
                  }),
                }),
              )
            }
            onCloseAutoFocus={settleFocus}
          />
        ) : overlay.kind === "shortcutHelp" ? (
          <ShortcutHelpDialog onCloseAutoFocus={settleFocus} />
        ) : overlay.kind === "outcomeCreate" ? (
          <OutcomeCreateDialog
            initialTeamId={overlay.teamId}
            onClose={() => close()}
            onCloseAutoFocus={settleFocus}
          />
        ) : overlay.kind === "teamCreate" ? (
          <TeamCreateDialog
            onCreated={(key) =>
              closeAndNavigate(() =>
                navigate({ to: "/teams/$key", params: { key } }),
              )
            }
            onCancel={() => close()}
            onCloseAutoFocus={settleFocus}
          />
        ) : "context" in overlay ? (
          <TaskComposeDialog
            context={overlay.context}
            fromTemplate={overlay.kind === "template"}
            onCreated={(identifier, batch) =>
              close({
                kind: "ranPageCommand",
                run: () => {
                  if (batch) {
                    setMessage(null);
                    host.announce(
                      `Created ${batch.count} tasks (${identifier} to ${batch.last})`,
                      true,
                    );
                  } else setMessage(identifier);
                },
              })
            }
            onDiscard={() => close()}
            onCloseAutoFocus={settleFocus}
          />
        ) : null}
      </Dialog>
    </HostContext>
  );
}
