import { logoutRoute, type User } from "@resolay/schema";
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, Outlet, useNavigate, useParams } from "@tanstack/react-router";
import { useEffect } from "react";
import {
  api,
  instanceQuery,
  meQuery,
  projectsQuery,
  unreadInboxCountQuery,
} from "../api.ts";
import { renewPushAtStart } from "../browser-push.ts";
import { Button } from "../ui/button.tsx";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu.tsx";

export function AppShell() {
  const { data: instance } = useSuspenseQuery(instanceQuery);
  const { data: me } = useSuspenseQuery(meQuery);
  const queryClient = useQueryClient();
  useEffect(() => {
    void renewPushAtStart(queryClient);
  }, [queryClient]);
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="flex h-12 shrink-0 items-center gap-1 border-line border-b bg-surface px-3">
        <Link
          to="/"
          className="mr-2 max-w-48 truncate rounded-md px-2 py-1 font-semibold"
        >
          {instance.workspaceName}
        </Link>
        <nav aria-label="Main" className="flex items-center gap-1">
          <Link to="/" activeOptions={{ exact: true }} className={navLink}>
            On me
          </Link>
          <InboxLink />
          <ProjectSwitcher />
          <Link to="/agents" className={navLink}>
            Agents
          </Link>
        </nav>
        <div className="ml-auto">
          <UserMenu user={me} />
        </div>
      </header>
      <main className="flex-1">
        <Outlet />
      </main>
    </div>
  );
}

const navLink =
  "flex items-center gap-1.5 rounded-md px-2 py-1 text-[13px] font-medium text-ink-muted hover:bg-hover hover:text-ink aria-[current=page]:bg-hover aria-[current=page]:text-ink";

function InboxLink() {
  const { data: unread = 0 } = useQuery(unreadInboxCountQuery);
  return (
    <Link to="/inbox" className={navLink}>
      Inbox{" "}
      {unread === 0 ? null : (
        <span className="min-w-5 rounded-full bg-focus px-1.5 text-center text-[11px] font-semibold text-primary-ink tabular-nums">
          {unread}
          <span className="sr-only"> unread</span>
        </span>
      )}
    </Link>
  );
}

function ProjectSwitcher() {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const currentKey = useParams({
    strict: false,
    select: (params) => params.key,
  });
  const current = projects.find((project) => project.key === currentKey);
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant="ghost">
          {current?.name ?? "Projects"}
          <Chevron />
        </Button>
      </MenuTrigger>
      <MenuContent align="start">
        {projects.length === 0 ? (
          <MenuLabel>No projects yet</MenuLabel>
        ) : (
          projects.map((project) => (
            <MenuItem key={project.id} asChild>
              <Link to="/projects/$key" params={{ key: project.key }}>
                <span className="w-12 shrink-0 font-mono text-xs text-ink-muted">
                  {project.key}
                </span>
                <span className="truncate">{project.name}</span>
              </Link>
            </MenuItem>
          ))
        )}
      </MenuContent>
    </Menu>
  );
}

function UserMenu({ user }: { user: User }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const signOut = useMutation({
    mutationFn: () => api.request(logoutRoute),
    onSuccess: async () => {
      queryClient.clear();
      await navigate({ to: "/sign-in" });
    },
  });
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant="ghost">
          <span
            aria-hidden
            className="grid size-5 place-items-center rounded-full bg-primary text-[10px] font-semibold text-primary-ink"
          >
            {user.displayName.slice(0, 1).toUpperCase()}
          </span>
          {user.displayName}
        </Button>
      </MenuTrigger>
      <MenuContent align="end">
        <MenuLabel>{user.email}</MenuLabel>
        <MenuSeparator />
        <MenuItem asChild>
          <Link to="/settings/notifications">Notifications</Link>
        </MenuItem>
        <MenuItem asChild>
          <Link to="/settings/account/security">Security &amp; access</Link>
        </MenuItem>
        {user.role === "admin" ? (
          <>
            <MenuSeparator />
            <MenuLabel>Administration</MenuLabel>
            <MenuItem asChild>
              <Link to="/settings/security">Security</Link>
            </MenuItem>
            <MenuSeparator />
          </>
        ) : null}
        <MenuItem onSelect={() => signOut.mutate()}>Sign out</MenuItem>
      </MenuContent>
    </Menu>
  );
}

function Chevron() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className="size-3.5">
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
