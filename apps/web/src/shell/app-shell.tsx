import { logoutRoute, type Project } from "@resolay/schema";
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  type AnyRouter,
  Link,
  Outlet,
  type ParsedLocation,
  useMatch,
  useNavigate,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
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
  managesProject,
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
  const inSettings =
    useMatch({
      from: "/app/settings",
      shouldThrow: false,
      select: () => true,
    }) ?? false;
  const backToApp = useLastPageOutsideSettings();
  return (
    <CommandHost>
      {useWideEnoughForTheSidebar() ? (
        <div className="flex">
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
          <main className="min-w-0 flex-1">
            <Outlet />
          </main>
        </div>
      ) : (
        <>
          <header className="sticky top-0 z-30 flex h-12 items-center gap-1 border-line border-b bg-surface px-2">
            {inSettings ? (
              <NavigationDrawer
                title="Settings"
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
          <main>
            <Outlet />
          </main>
        </>
      )}
    </CommandHost>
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

function NavigationDrawer({
  title,
  trigger,
  children,
}: {
  title: string;
  trigger: ReactNode;
  children: ReactNode;
}) {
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
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DrawerContent
        title={title}
        onClick={closeOnLinkChosen}
        onCloseAutoFocus={(event) => {
          if (drawer.state === "closed" && drawer.focus === "page") {
            event.preventDefault();
          }
        }}
      >
        {children}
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

const sidebarHeading =
  "mt-4 flex h-7 shrink-0 items-center px-2 text-xs font-medium text-ink-muted";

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
        className={`${sidebarHeading} gap-1 rounded-md hover:bg-hover hover:text-ink`}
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
                  <ProjectName project={project} />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

function ProjectName({ project }: { project: Project }) {
  return (
    <>
      <span
        aria-hidden
        className="grid size-4.5 shrink-0 place-items-center rounded border border-line text-[10px] font-semibold"
      >
        {Array.from(project.name)[0]?.toUpperCase()}
      </span>
      <span className="truncate">{project.name}</span>
    </>
  );
}

function SettingsNav({ backToApp }: { backToApp: AppPage }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const managed = projects.filter((project) => managesProject(project, me));
  return (
    <nav
      aria-label="Settings"
      className="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto p-2"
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
      <SettingsSection title="Account">
        <li>
          <Link to="/settings/notifications" className={sidebarItem}>
            Notifications
          </Link>
        </li>
        <li>
          <Link to="/settings/account/security" className={sidebarItem}>
            Security &amp; access
          </Link>
        </li>
      </SettingsSection>
      {me.role === "admin" ? (
        <SettingsSection title="Administration">
          <li>
            <Link to="/settings/security" className={sidebarItem}>
              Security
            </Link>
          </li>
        </SettingsSection>
      ) : null}
      {managed.length === 0 ? null : (
        <SettingsSection title="Your projects">
          {managed.map((project) => (
            <li key={project.id}>
              <Link
                to="/projects/$key/settings"
                params={{ key: project.key }}
                className={sidebarItem}
              >
                <ProjectName project={project} />
              </Link>
            </li>
          ))}
        </SettingsSection>
      )}
    </nav>
  );
}

function SettingsSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <>
      <h2 className={sidebarHeading}>{title}</h2>
      <ul className="grid gap-px">{children}</ul>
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
        <MenuLabel className="flex items-center gap-1 px-2 pt-1.5 font-semibold tracking-tight text-ink">
          <KeystoneMark />
          Resolay
        </MenuLabel>
        <MenuLabel>{me.email}</MenuLabel>
        <MenuSeparator />
        <MenuItem asChild>
          <Link to="/settings/notifications">Settings</Link>
        </MenuItem>
        <MenuSeparator />
        <MenuItem onSelect={() => signOut.mutate()}>Sign out</MenuItem>
      </MenuContent>
    </Menu>
  );
}

function KeystoneMark() {
  return (
    <svg viewBox="0 0 512 512" aria-hidden className="size-4.5 shrink-0">
      <rect
        width="512"
        height="512"
        rx="112"
        className="fill-primary dark:hidden"
      />
      <path
        d="M141.43 349.12L141.44 346.92L141.48 344.84L141.54 342.76L141.63 340.68L141.74 338.61L141.87 336.53L142.03 334.46L142.22 332.39L142.42 330.32L142.66 328.25L142.91 326.19L143.2 324.13L143.5 322.07L143.83 320.01L144.19 317.97L144.57 315.92L144.97 313.88L145.4 311.84L145.85 309.81L146.32 307.79L146.82 305.77L147.34 303.76L147.89 301.75L148.46 299.75L149.05 297.76L149.67 295.77L150.31 293.79L150.98 291.82L151.66 289.86L152.37 287.9L153.11 285.96L153.86 284.02L154.64 282.09L155.45 280.17L156.27 278.26L157.12 276.36L157.99 274.47L158.88 272.6L159.79 270.73L160.73 268.87L161.69 267.02L162.67 265.19L163.67 263.37L164.69 261.55L165.73 259.76L166.8 257.97L167.89 256.2L168.99 254.44L170.12 252.69L171.27 250.95L172.44 249.23L173.63 247.53L174.84 245.83L176.07 244.16L177.31 242.49L178.58 240.85L179.87 239.21L181.18 237.59L182.5 235.99L183.85 234.41L185.21 232.84L186.59 231.28L187.99 229.74L189.41 228.22L190.85 226.72L192.3 225.23L193.77 223.76L195.26 222.31L196.77 220.87L198.29 219.46L199.83 218.06L201.38 216.68L202.96 215.31L204.54 213.97L206.15 212.65L207.77 211.34L209.4 210.05L211.05 208.79L212.72 207.54L214.39 206.31L216.09 205.11L217.79 203.92L219.52 202.75L221.25 201.6L223 200.48L224.76 199.37L226.54 198.29L228.32 197.22L230.12 196.18L231.94 195.16L233.76 194.16L235.59 193.18L237.44 192.23L239.3 191.29L241.17 190.38L243.16 189.44L245.44 188.17L247.54 186.61L249.42 184.79L251.05 182.74L252.39 180.49L253.43 178.09L254.15 175.58L254.53 172.99L254.57 170.37L254.27 167.77L253.63 165.24L252.67 162.8L251.4 160.52L249.84 158.42L248.02 156.54L245.97 154.91L243.73 153.57L241.33 152.53L238.81 151.81L236.22 151.43L233.61 151.39L231.01 151.69L228.47 152.33L226.04 153.29L223.84 154.33L221.54 155.45L219.26 156.6L217 157.77L214.74 158.97L212.5 160.2L210.28 161.45L208.07 162.73L205.88 164.03L203.7 165.37L201.54 166.72L199.39 168.1L197.26 169.51L195.15 170.94L193.06 172.4L190.98 173.88L188.92 175.39L186.87 176.92L184.85 178.48L182.84 180.05L180.86 181.66L178.89 183.28L176.94 184.93L175.01 186.6L173.1 188.3L171.21 190.01L169.34 191.75L167.5 193.51L165.67 195.3L163.86 197.1L162.08 198.93L160.32 200.77L158.58 202.64L156.86 204.53L155.16 206.43L153.49 208.36L151.84 210.31L150.21 212.28L148.61 214.26L147.03 216.26L145.47 218.29L143.94 220.33L142.43 222.39L140.94 224.47L139.49 226.56L138.05 228.67L136.64 230.8L135.26 232.94L133.9 235.1L132.57 237.28L131.26 239.47L129.98 241.68L128.72 243.9L127.49 246.14L126.29 248.39L125.11 250.66L123.97 252.94L122.84 255.23L121.75 257.54L120.68 259.86L119.64 262.19L118.63 264.53L117.65 266.89L116.69 269.25L115.76 271.63L114.86 274.02L113.99 276.42L113.15 278.83L112.33 281.24L111.55 283.67L110.79 286.11L110.06 288.56L109.36 291.01L108.69 293.47L108.05 295.95L107.43 298.42L106.85 300.91L106.3 303.4L105.77 305.9L105.28 308.4L104.81 310.91L104.38 313.43L103.97 315.95L103.6 318.47L103.25 321L102.94 323.53L102.65 326.07L102.39 328.61L102.17 331.15L101.97 333.7L101.81 336.24L101.67 338.79L101.57 341.34L101.49 343.9L101.44 346.45L101.43 348.88L101.59 351.49L102.08 354.06L102.91 356.54L104.05 358.9L105.49 361.08L107.2 363.06L109.16 364.8L111.33 366.26L113.67 367.43L116.14 368.29L118.7 368.81L121.31 369L123.92 368.84L126.49 368.35L128.97 367.52L131.33 366.38L133.51 364.94L135.49 363.23L137.22 361.27L138.69 359.1L139.86 356.76L140.72 354.29L141.24 351.73Z"
        className="fill-primary-ink dark:fill-primary"
      />
      <path
        d="M362.28 352.32L363.52 351.28L364.79 350.2L366.05 349.12L367.29 348.04L368.51 346.96L369.72 345.88L370.91 344.79L372.08 343.71L373.24 342.63L374.39 341.54L375.51 340.45L376.62 339.37L377.72 338.28L378.79 337.19L379.86 336.1L380.9 335L381.93 333.91L382.94 332.81L383.94 331.71L384.92 330.61L385.88 329.51L386.83 328.41L387.76 327.3L388.68 326.19L389.58 325.08L390.46 323.97L391.33 322.85L392.17 321.73L393.01 320.61L393.82 319.48L394.62 318.35L395.4 317.22L396.17 316.08L396.91 314.94L397.64 313.79L398.35 312.65L399.05 311.49L399.72 310.34L400.38 309.18L401.02 308.01L401.65 306.84L402.25 305.67L402.83 304.49L403.4 303.3L403.95 302.11L404.47 300.92L404.98 299.72L405.47 298.52L405.93 297.31L406.38 296.1L406.81 294.88L407.21 293.65L407.59 292.43L407.96 291.19L408.29 289.96L408.61 288.71L408.91 287.47L409.18 286.22L409.43 284.97L409.65 283.71L409.85 282.45L410.03 281.18L410.18 279.92L410.31 278.65L410.41 277.38L410.49 276.11L410.54 274.84L410.57 273.56L410.57 272.29L410.55 271.02L410.5 269.75L410.42 268.48L410.32 267.21L410.19 265.94L410.04 264.68L409.86 263.42L409.66 262.16L409.43 260.91L409.18 259.66L408.94 258.61L408.2 256.11L407.14 253.71L405.78 251.48L404.14 249.45L402.24 247.64L400.13 246.1L397.83 244.85L395.39 243.91L392.85 243.29L390.24 243.02L387.63 243.08L385.04 243.49L382.53 244.23L380.14 245.29L377.91 246.65L375.87 248.29L374.07 250.19L372.53 252.3L371.28 254.6L370.34 257.04L369.72 259.58L369.45 262.19L369.51 264.8L369.92 267.39L370.06 268.04L370.16 268.5L370.24 268.96L370.32 269.41L370.38 269.87L370.44 270.33L370.48 270.78L370.52 271.24L370.54 271.71L370.56 272.17L370.57 272.64L370.57 273.11L370.56 273.58L370.54 274.06L370.51 274.54L370.47 275.03L370.42 275.52L370.36 276.02L370.29 276.53L370.21 277.04L370.12 277.56L370.01 278.09L369.9 278.62L369.77 279.17L369.63 279.72L369.47 280.27L369.31 280.84L369.13 281.42L368.94 282L368.73 282.59L368.51 283.19L368.27 283.8L368.02 284.42L367.76 285.05L367.48 285.68L367.18 286.33L366.87 286.98L366.54 287.64L366.2 288.31L365.84 288.99L365.46 289.68L365.06 290.37L364.65 291.07L364.23 291.78L363.78 292.5L363.32 293.23L362.84 293.96L362.34 294.7L361.82 295.45L361.29 296.21L360.73 296.97L360.16 297.74L359.58 298.52L358.97 299.3L358.34 300.09L357.7 300.89L357.04 301.69L356.36 302.5L355.66 303.32L354.94 304.14L354.2 304.96L353.45 305.8L352.67 306.63L351.88 307.48L351.07 308.33L350.24 309.18L349.39 310.04L348.52 310.9L347.63 311.77L346.72 312.65L345.8 313.53L344.86 314.41L343.89 315.3L342.91 316.19L341.91 317.09L340.89 317.99L339.85 318.89L338.8 319.8L337.72 320.72L336.58 321.68L334.69 323.48L333.05 325.52L331.69 327.76L330.64 330.16L329.9 332.67L329.51 335.25L329.45 337.87L329.73 340.47L330.35 343.01L331.3 345.45L332.56 347.74L334.11 349.85L335.91 351.74L337.95 353.38L340.19 354.74L342.58 355.79L345.1 356.52L347.68 356.92L350.3 356.98L352.9 356.7L355.44 356.08L357.88 355.13L360.17 353.87Z"
        className="fill-primary-ink dark:fill-primary"
      />
      <path
        d="M335.43 143L346.6 165.63L371.57 169.26L353.5 186.87L357.77 211.74L335.43 200L313.09 211.74L317.36 186.87L299.29 169.26L324.26 165.63Z"
        className="fill-star"
      />
    </svg>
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
