import {
  deleteViewRoute,
  type Project,
  type ProjectId,
  type SavedView,
  type UpdateView,
  updateViewRoute,
  type ViewId,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  type UseQueryResult,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import {
  api,
  managesProject,
  meQuery,
  projectById,
  projectsQuery,
  ReloadNeeded,
  statusesQuery,
  viewQuery,
  viewsQuery,
  viewTasksQuery,
} from "../api.ts";
import { calendarDay, shortDay } from "../due.ts";
import { useActorNames } from "../names.ts";
import { problemMessage } from "../problem-message.ts";
import { displayOf, filtersOfView } from "../saved-view.ts";
import {
  usePageCommands,
  whenNothingHasFocus,
} from "../shell/command-host.tsx";
import { teamViews } from "../task-list.ts";
import { Button, buttonStyles } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { FormAlert } from "../ui/form-alert.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu.tsx";
import { ViewForm } from "../ui/save-view.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { useFilterWords } from "../ui/task-filters.tsx";
import { useReturnFocus } from "../ui/use-return-focus.ts";
import { NotFound } from "./not-found.tsx";
import { ProjectTaskHeader, TeamTasks } from "./team.tsx";

export function ViewsScreen({
  projectId,
  id,
}: {
  projectId: ProjectId | null;
  id: string | undefined;
}) {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const project = projectId && projectById(projects, projectId);
  if (!project) return <NotFound />;
  return id ? (
    <OpenView key={id} project={project} id={id} />
  ) : (
    <ViewList key={project.id} project={project} />
  );
}

const absent = "This view does not exist, or you cannot open it.";

const stops = (error: unknown) =>
  error instanceof ReloadNeeded || isProblem(error, "view-filter-unsupported");

function ViewsPage({
  project,
  children,
}: {
  project: Project;
  children: ReactNode;
}) {
  return (
    <div className="px-4 py-6">
      <ProjectTaskHeader project={project} />
      <div className="mx-auto mt-4 grid max-w-248 gap-6">{children}</div>
    </div>
  );
}

function NotShown({
  project,
  query: { error, isPending, refetch },
  reload = new ReloadNeeded().message,
}: {
  project: Project;
  query: Pick<UseQueryResult, "error" | "isPending" | "refetch">;
  reload?: string;
}) {
  return (
    <ViewsPage project={project}>
      {isPending ? (
        <LoadingRows />
      ) : stops(error) ? (
        <EmptyState
          title={reload}
          action={<Button onClick={() => location.reload()}>Reload</Button>}
        />
      ) : error && !isProblem(error, "not-found") ? (
        <LoadError error={error} onRetry={() => void refetch()} />
      ) : (
        <EmptyState
          title={absent}
          action={
            <Link
              to="/teams/$key/views/{-$id}"
              params={{ key: project.key, id: undefined }}
              className={buttonStyles("secondary")}
            >
              Views of {project.name}
            </Link>
          }
        />
      )}
    </ViewsPage>
  );
}

function useViewWords(project: Project) {
  const { data: statuses } = useSuspenseQuery(statusesQuery(project.key));
  const { conditionsOf } = useFilterWords(project.key, statuses);
  return ({ viewType, filter }: SavedView) => {
    const filters = filtersOfView(filter);
    if (filters === null) return [new ReloadNeeded().message];
    const conditions = conditionsOf(filters);
    return viewType === "allTasks" && conditions.length > 0
      ? conditions
      : [teamViews[viewType].label, ...conditions];
  };
}

function useLinkCopy({ key }: Project) {
  const [said, setSaid] = useState("");
  const copyLink = async (id: ViewId) => {
    const link = `${location.origin}/teams/${key}/views/${id}`;
    try {
      await navigator.clipboard.writeText(link);
      setSaid("Link copied");
    } catch {
      setSaid(`The link could not be copied: ${link}`);
    }
  };
  return { said, copyLink };
}

function focusView(id: ViewId) {
  const actions = document.querySelector<HTMLElement>(`[data-view="${id}"]`);
  if (actions) actions.focus();
  else whenNothingHasFocus();
}

function ViewList({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  const { data: me } = useSuspenseQuery(meQuery);
  const { copyLink, said } = useLinkCopy(project);
  const [asked, setAsked] = useState<{ view: SavedView; renames: boolean }>();
  const change = useMutation({
    mutationFn: ({ view, body }: { view: SavedView; body?: UpdateView }) => {
      const params = { id: view.id };
      const headers = { "if-match": `"${view.version}"` };
      return body
        ? api.request(updateViewRoute, { params, headers, body })
        : api.request(deleteViewRoute, { params, headers });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["views"] }),
  });
  const { error, isPending, variables } = change;
  const changed = change.isSuccess && variables?.view.id;
  useEffect(() => {
    if (changed) whenNothingHasFocus(() => focusView(changed));
  }, [changed]);
  const views = useQuery(viewsQuery(project.key));
  const wordsOf = useViewWords(project);
  const actorName = useActorNames();
  const today = calendarDay(new Date());
  const { key } = project;
  const onOpen = useReturnFocus();
  useEffect(() => whenNothingHasFocus, []);
  const joined = project.myRole !== null || me.workspaceRole === "owner";
  const ask = (view: SavedView, renames: boolean) => () => {
    change.reset();
    setAsked({ view, renames });
  };
  if (!views.data || stops(views.error)) {
    const reload = "Reload to see these views.";
    return <NotShown project={project} query={views} reload={reload} />;
  }
  const actionsOf = (view: SavedView) => {
    const { id, name, shared } = view;
    const own = view.ownerId === me.id;
    const share = () => change.mutate({ view, body: { shared: !shared } });
    return (
      <Menu>
        <MenuTrigger
          data-view={id}
          className="min-h-7 w-6 shrink-0 rounded-md text-ink-muted hover:bg-hover hover:text-ink"
          aria-label={`${name} actions`}
        >
          ⋯
        </MenuTrigger>
        <MenuContent
          align="end"
          onCloseAutoFocus={() => whenNothingHasFocus(() => focusView(id))}
        >
          {(joined || !shared) && (
            <MenuItem onSelect={ask(view, true)}>Rename</MenuItem>
          )}
          {own && joined && (
            <MenuItem onSelect={share}>
              {shared ? "Make personal" : "Share with the team"}
            </MenuItem>
          )}
          <MenuItem onSelect={() => void copyLink(id)}>Copy link</MenuItem>
          {(own ? joined || !shared : managesProject(project, me)) && (
            <MenuItem onSelect={ask(view, false)}>Delete…</MenuItem>
          )}
        </MenuContent>
      </Menu>
    );
  };
  const rowOf = (view: SavedView) => (
    <li key={view.id} className={`${row} wrap-anywhere`}>
      <div className="grid min-w-0 flex-1 gap-x-4 md:grid-cols-[1fr_2fr]">
        <Link
          to="/teams/$key/views/{-$id}"
          params={{ key, id: view.id }}
          onClick={(click) => onOpen(view.id, click)}
          className="font-medium"
        >
          {view.name}
        </Link>
        <span className="text-ink-muted">{wordsOf(view).join(", ")}</span>
      </div>
      {view.shared && (
        <span className="max-w-48 text-ink-muted max-md:hidden">
          {actorName(view.updatedById)},{" "}
          {shortDay(calendarDay(new Date(view.updatedAt)), today)}
        </span>
      )}
      {actionsOf(view)}
    </li>
  );
  const target = asked?.view;
  const settle = (_: unknown, error: Error | null) => {
    const list = queryClient.getQueryData(viewsQuery(key).queryKey);
    const view = error && list?.find(({ id }) => id === target?.id);
    setAsked((at) => (at && view ? { ...at, view } : undefined));
  };
  const action = asked?.renames ? "Rename" : "Delete";
  const description = `${target?.shared ? "The view goes away for everyone. " : ""}Its tasks stay.`;
  const alert = isProblem(error, "precondition-failed")
    ? `“${variables?.view.name}” changed in the meantime, so ${variables?.body ? "your change was not saved. The list" : "nothing was deleted. This dialog"} now shows the view as it is.`
    : isProblem(error, "not-found")
      ? absent
      : error && problemMessage(error);
  const byName = views.data.toSorted((a, b) => a.name.localeCompare(b.name));
  return (
    <ViewsPage project={project}>
      <output className="wrap-anywhere empty:absolute">{said}</output>
      {!target && alert && <FormAlert>{alert}</FormAlert>}
      {byName.length === 0 && (
        <EmptyState
          title="No views yet."
          action={
            <Link
              to="/teams/$key"
              params={{ key }}
              className={buttonStyles("secondary")}
            >
              All tasks
            </Link>
          }
        >
          Filter the team's tasks, then choose Save view.
        </EmptyState>
      )}
      {["Shared", "Personal"].map((title) => {
        const listed = byName.filter((v) => v.shared === (title === "Shared"));
        return listed.length === 0 ? null : (
          <Section key={title} title={title}>
            <ul className={rows}>{listed.map(rowOf)}</ul>
          </Section>
        );
      })}
      <Dialog
        open={!!target}
        onOpenChange={() => isPending || setAsked(undefined)}
      >
        {target && (
          <ViewForm
            title={`${action} ${target.name}${asked?.renames ? "" : "?"}`}
            action={action}
            {...(asked?.renames ? { name: target.name } : { description })}
            alert={alert}
            saving={isPending}
            onSubmit={({ name }) => {
              const body = asked?.renames && { body: { name } };
              change.mutate({ view: target, ...body }, { onSettled: settle });
            }}
            onCloseAutoFocus={() => focusView(target.id)}
          />
        )}
      </Dialog>
    </ViewsPage>
  );
}

function OpenView({ project, id }: { project: Project; id: string }) {
  const found = useQuery(viewQuery(id));
  return found.data?.teamId === project.id && !stops(found.error) ? (
    <ViewTasks project={project} view={found.data} />
  ) : (
    <NotShown project={project} query={found} />
  );
}

function ViewTasks({ project, view }: { project: Project; view: SavedView }) {
  const wordsOf = useViewWords(project);
  const tasks = useQuery(viewTasksQuery(view));
  const { copyLink, said } = useLinkCopy(project);
  const copy = { id: "copy-view-link", label: "Copy view link" };
  usePageCommands("View", () => [{ ...copy, run: () => copyLink(view.id) }]);
  const filters = filtersOfView(view.filter);
  if (filters === null) throw new ReloadNeeded();
  if (stops(tasks.error) || isProblem(tasks.error, "not-found"))
    return <NotShown project={project} query={tasks} />;
  return (
    <TeamTasks
      project={project}
      viewType={view.viewType}
      title={view.name}
      tasks={tasks}
      filters={filters}
      display={displayOf(view)}
      timeZone={view.timeZone}
      noMatch={<EmptyState title="No tasks in this view" />}
      conditions={() => (
        <section
          aria-label="Filter of this view"
          className="mx-auto mt-3 flex max-w-248 flex-wrap gap-x-4 gap-y-1 px-2 text-xs wrap-anywhere"
        >
          {wordsOf(view).map((words) => (
            <span key={words}>{words}</span>
          ))}
          {view.missing.length > 0 && (
            <span>Part of this filter no longer exists.</span>
          )}
          <output className="empty:absolute">{said}</output>
        </section>
      )}
    />
  );
}
