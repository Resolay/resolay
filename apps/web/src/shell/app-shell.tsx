import { logoutRoute } from "@resolay/schema";
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, Outlet, useMatch, useNavigate } from "@tanstack/react-router";
import {
  type MouseEvent,
  type ReactNode,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
} from "react";
import {
  api,
  instanceQuery,
  meQuery,
  projectsQuery,
  unreadInboxCountQuery,
} from "../api.ts";
import { renewPushAtStart } from "../browser-push.ts";
import { forgetComposeDraft } from "../compose-draft.ts";
import { Dialog, DialogTrigger, DrawerContent } from "../ui/dialog.tsx";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu.tsx";
import { CommandHost, useCommandHost } from "./command-host.tsx";

export function AppShell() {
  const { data: instance } = useSuspenseQuery(instanceQuery);
  const workspaceName = instance.workspaceName ?? "Resolay";
  const queryClient = useQueryClient();
  useEffect(() => {
    void renewPushAtStart(queryClient);
  }, [queryClient]);
  return (
    <CommandHost>
      {useWideEnoughForTheSidebar() ? (
        <div className="flex">
          <aside className="sticky top-0 flex h-dvh w-rail shrink-0 flex-col border-line border-r">
            <WorkspaceSidebar
              workspaceName={workspaceName}
              actions={<ShellActions />}
            />
          </aside>
          <main className="min-w-0 flex-1">
            <Outlet />
          </main>
        </div>
      ) : (
        <>
          <header className="sticky top-0 z-30 flex h-12 items-center gap-1 border-line border-b bg-surface px-2">
            <NavigationDrawer workspaceName={workspaceName} />
            <span className="min-w-0 flex-1 truncate font-semibold">
              {workspaceName}
            </span>
            <ShellActions />
          </header>
          <main>
            <Outlet />
          </main>
        </>
      )}
    </CommandHost>
  );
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

const wideEnoughForTheSidebar = window.matchMedia("(min-width: 48rem)");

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
  | { state: "open" }
  | { state: "closed"; focus: "trigger" | "page" };

function NavigationDrawer({ workspaceName }: { workspaceName: string }) {
  const [drawer, setDrawer] = useState<Drawer>({
    state: "closed",
    focus: "trigger",
  });
  const open = drawer.state === "open";

  function closeOnLinkChosen(event: MouseEvent<HTMLDivElement>) {
    if (event.target instanceof Element && event.target.closest("a")) {
      setDrawer({ state: "closed", focus: "page" });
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
      <DialogTrigger asChild>
        <button
          type="button"
          aria-label="Open navigation"
          className="grid size-8 place-items-center rounded-md text-ink-muted hover:bg-hover hover:text-ink"
        >
          <MenuIcon />
        </button>
      </DialogTrigger>
      <DrawerContent
        title={workspaceName}
        onClick={closeOnLinkChosen}
        onCloseAutoFocus={(event) => {
          if (drawer.state === "closed" && drawer.focus === "page") {
            event.preventDefault();
          }
        }}
      >
        <WorkspaceSidebar workspaceName={workspaceName} />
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
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
      <div className="flex items-center gap-1">
        <WorkspaceMenu workspaceName={workspaceName} />
        {actions}
      </div>
      <nav
        aria-label="Main"
        className="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto"
      >
        <InboxLink />
        <MyTasksLink />
        <ProjectNav />
        <Link to="/agents" className={`mt-4 ${sidebarItem}`}>
          Agents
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
      My tasks
    </Link>
  );
}

const sidebarItem =
  "relative flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-[13px] font-medium text-ink-muted hover:bg-hover hover:text-ink aria-[current=page]:bg-tint aria-[current=page]:text-ink aria-[current=page]:before:absolute aria-[current=page]:before:inset-y-1.5 aria-[current=page]:before:left-0 aria-[current=page]:before:w-0.5 aria-[current=page]:before:rounded-full aria-[current=page]:before:bg-primary";

function InboxLink() {
  const { data: unread = 0 } = useQuery(unreadInboxCountQuery);
  return (
    <Link to="/inbox" className={sidebarItem}>
      Inbox{" "}
      {unread === 0 ? null : (
        <span className="ml-auto min-w-5 rounded-full bg-focus px-1.5 text-center text-[11px] font-semibold text-primary-ink tabular-nums">
          {unread}
          <span className="sr-only"> unread</span>
        </span>
      )}
    </Link>
  );
}

function ProjectNav() {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const [expanded, setExpanded] = useState(true);
  const groupId = useId();
  return (
    <>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={groupId}
        onClick={() => setExpanded(!expanded)}
        className="mt-4 flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-ink-muted hover:bg-hover hover:text-ink"
      >
        Projects
        <Chevron className={expanded ? "" : "-rotate-90"} />
      </button>
      <div id={groupId} hidden={!expanded}>
        {projects.length === 0 ? (
          <p className="px-2 py-1 text-xs text-ink-faint">No projects yet</p>
        ) : (
          <ul className="grid gap-px">
            {projects.map((project) => (
              <li key={project.id}>
                <Link
                  to="/projects/$key"
                  params={{ key: project.key }}
                  className={sidebarItem}
                >
                  <span
                    aria-hidden
                    className="grid size-4.5 shrink-0 place-items-center rounded border border-line text-[10px] font-semibold"
                  >
                    {Array.from(project.name)[0]?.toUpperCase()}
                  </span>
                  <span className="truncate">{project.name}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

function WorkspaceMenu({ workspaceName }: { workspaceName: string }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const signOut = useMutation({
    mutationFn: () => api.request(logoutRoute),
    onSuccess: async () => {
      queryClient.clear();
      forgetComposeDraft();
      await navigate({ to: "/sign-in" });
    },
  });
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 text-[13px] font-semibold text-ink hover:bg-hover"
        >
          <span className="min-w-0 flex-1 truncate text-left">
            {workspaceName}
          </span>
          <Chevron />
        </button>
      </MenuTrigger>
      <MenuContent align="start">
        <MenuLabel className="px-2 pt-1.5 font-semibold tracking-tight text-ink">
          Resolay
        </MenuLabel>
        <MenuLabel>{me.email}</MenuLabel>
        <MenuSeparator />
        <MenuItem asChild>
          <Link to="/settings/notifications">Settings</Link>
        </MenuItem>
        <MenuItem asChild>
          <Link to="/settings/account/security">Security &amp; access</Link>
        </MenuItem>
        {me.role === "admin" ? (
          <>
            <MenuSeparator />
            <MenuLabel>Administration</MenuLabel>
            <MenuItem asChild>
              <Link to="/settings/security">Security</Link>
            </MenuItem>
          </>
        ) : null}
        <MenuSeparator />
        <MenuItem onSelect={() => signOut.mutate()}>Sign out</MenuItem>
      </MenuContent>
    </Menu>
  );
}

function Chevron({ className = "" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden
      className={`size-3.5 shrink-0 ${className}`}
    >
      <path
        d="m4 6 4 4 4-4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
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

function ComposeIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className="size-4">
      <path
        d="M8.5 2.75H4.25a1.5 1.5 0 0 0-1.5 1.5v7.5a1.5 1.5 0 0 0 1.5 1.5h7.5a1.5 1.5 0 0 0 1.5-1.5V7.5M11.75 2.25l2 2L8.5 9.5l-2.5.5.5-2.5z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function MenuIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className="size-4">
      <path
        d="M2.5 4h11M2.5 8h11M2.5 12h11"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}
