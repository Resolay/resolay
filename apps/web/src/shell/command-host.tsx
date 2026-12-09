import type { ProjectId } from "@resolay/schema";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { projectsQuery } from "../api.ts";
import { type Command, type CommandGroup, mergedByLabel } from "../commands.ts";
import type { ComposeContext } from "../compose-draft.ts";
import {
  setSingleKeyShortcuts,
  shellKeyOf,
  singleKeyShortcutsOn,
} from "../shell-keys.ts";
import { CommandPalette } from "../ui/command-palette.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { TaskComposeDialog } from "../ui/task-compose-dialog.tsx";

type Overlay =
  | { kind: "closed" }
  | { kind: "commandMenu" }
  | { kind: "composer"; context: ComposeContext | null };

type PageCommands = { group: string; commands: () => Command[] };

type Host = {
  canCreate: boolean;
  openCommandMenu: () => void;
  openComposer: (context?: ComposeContext) => void;
  addPageCommands: (entry: PageCommands) => () => void;
  addComposeProject: (projectId: ProjectId) => () => void;
};

const HostContext = createContext<Host | null>(null);

export function useCommandHost(): Host {
  const host = useContext(HostContext);
  if (host === null) throw new Error("useCommandHost needs a CommandHost");
  return host;
}

export function usePageCommands(group: string, commands: () => Command[]) {
  const { addPageCommands } = useCommandHost();
  const latest = useRef(commands);
  useLayoutEffect(() => {
    latest.current = commands;
  });
  useEffect(
    () => addPageCommands({ group, commands: () => latest.current() }),
    [addPageCommands, group],
  );
}

export function useComposeProject(projectId: ProjectId) {
  const { addComposeProject } = useCommandHost();
  useEffect(() => addComposeProject(projectId), [addComposeProject, projectId]);
}

function focusAfterDismissal(invoker: HTMLElement | null) {
  if (invoker === null) return;
  if (invoker.isConnected) {
    invoker.focus();
    return;
  }
  const heading = document.querySelector<HTMLElement>("main h1");
  if (heading === null) return;
  heading.tabIndex = -1;
  heading.focus();
}

export function CommandHost({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const [overlay, setOverlay] = useState<Overlay>({ kind: "closed" });
  const current = useRef(overlay);
  const invoker = useRef<HTMLElement | null>(null);
  const afterClose = useRef<(() => void) | null>(null);
  const pageCommands = useRef(new Set<PageCommands>());
  const composeProjects = useRef<ProjectId[]>([]);
  const canCreate = projects.length > 0;

  function show(next: Overlay) {
    if (current.current.kind === "closed") {
      const focused = document.activeElement;
      invoker.current =
        focused instanceof HTMLElement && focused !== document.body
          ? focused
          : null;
    }
    current.current = next;
    setOverlay(next);
  }

  function close(then: (() => void) | null = null) {
    afterClose.current = then;
    current.current = { kind: "closed" };
    setOverlay(current.current);
  }

  function settleFocus(event: Event) {
    event.preventDefault();
    if (current.current.kind !== "closed") return;
    const then = afterClose.current;
    afterClose.current = null;
    if (then === null) {
      focusAfterDismissal(invoker.current);
      return;
    }
    then();
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) {
        focusAfterDismissal(invoker.current);
      }
    });
  }

  function pageContext(): ComposeContext | null {
    const projectId = composeProjects.current.at(-1);
    return projectId === undefined ? null : { projectId };
  }

  const [host] = useState<Omit<Host, "canCreate">>(() => ({
    openCommandMenu: () => show({ kind: "commandMenu" }),
    openComposer: (context) =>
      show({ kind: "composer", context: context ?? pageContext() }),
    addPageCommands: (entry) => {
      pageCommands.current.add(entry);
      return () => pageCommands.current.delete(entry);
    },
    addComposeProject: (projectId) => {
      composeProjects.current = [...composeProjects.current, projectId];
      return () => {
        const at = composeProjects.current.lastIndexOf(projectId);
        composeProjects.current = composeProjects.current.filter(
          (_, index) => index !== at,
        );
      };
    },
  }));

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (current.current.kind !== "closed") return;
      const key = shellKeyOf(event, singleKeyShortcutsOn);
      if (key === null) return;
      if (key === "createTask" && !canCreate) return;
      event.preventDefault();
      if (key === "commandMenu") host.openCommandMenu();
      else host.openComposer();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [host, canCreate]);

  const value = useMemo(() => ({ ...host, canCreate }), [host, canCreate]);

  const afterClosing = (go: () => Promise<void>) => () =>
    close(() => void go());

  function commandGroups(): CommandGroup[] {
    const go = (to: string) => afterClosing(() => navigate({ to }));
    const fromPage = mergedByLabel(
      [...pageCommands.current].map(({ group, commands }) => ({
        label: group,
        commands: commands().map((command) => ({
          ...command,
          run: () => close(command.run),
        })),
      })),
    );
    const shortcutsOn = singleKeyShortcutsOn();
    return [
      ...fromPage,
      ...(canCreate
        ? [
            {
              label: "Create",
              commands: [
                {
                  id: "create-task",
                  label: "Create new task",
                  run: () => host.openComposer(),
                },
              ],
            },
          ]
        : []),
      {
        label: "Navigate",
        commands: [
          { id: "inbox", label: "Go to Inbox", run: go("/inbox") },
          {
            id: "my-tasks",
            label: "Go to My tasks",
            run: go("/my-tasks/assigned"),
          },
          ...projects.map((project) => ({
            id: `project-${project.id}`,
            label: `Go to ${project.name}`,
            run: afterClosing(() =>
              navigate({
                to: "/projects/$key",
                params: { key: project.key },
              }),
            ),
          })),
          {
            id: "settings",
            label: "Go to Settings",
            run: go("/settings/notifications"),
          },
        ],
      },
      {
        label: "Shortcuts",
        commands: [
          {
            id: "single-key-shortcuts",
            label: shortcutsOn
              ? "Turn off single-key shortcuts"
              : "Turn on single-key shortcuts",
            run: () => {
              setSingleKeyShortcuts(!shortcutsOn);
              close();
            },
          },
        ],
      },
    ];
  }

  return (
    <HostContext value={value}>
      {children}
      <Dialog
        open={overlay.kind !== "closed"}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        {overlay.kind === "commandMenu" ? (
          <CommandPalette
            groups={commandGroups}
            onOpenTask={(identifier) =>
              afterClosing(() =>
                navigate({ to: "/tasks/$identifier", params: { identifier } }),
              )()
            }
            onCloseAutoFocus={settleFocus}
          />
        ) : overlay.kind === "composer" ? (
          <TaskComposeDialog
            context={overlay.context}
            onCreated={(identifier) => {
              close(() => {});
              void navigate({
                to: "/tasks/$identifier",
                params: { identifier },
              });
            }}
            onDiscard={() => close()}
            onCloseAutoFocus={settleFocus}
          />
        ) : null}
      </Dialog>
    </HostContext>
  );
}
