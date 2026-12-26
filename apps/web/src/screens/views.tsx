import type { Project, ProjectId, SavedView } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  type UseQueryResult,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect } from "react";
import {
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
import { displayOf, filtersOfView } from "../saved-view.ts";
import { whenNothingHasFocus } from "../shell/command-host.tsx";
import { teamViews } from "../task-list.ts";
import { Button, buttonStyles } from "../ui/button.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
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
          title="This view does not exist, or you cannot open it."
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

function ViewList({ project }: { project: Project }) {
  const views = useQuery(viewsQuery(project.key));
  const wordsOf = useViewWords(project);
  const actorName = useActorNames();
  const today = calendarDay(new Date());
  const { key } = project;
  const onOpen = useReturnFocus();
  useEffect(() => whenNothingHasFocus, []);
  if (!views.data || stops(views.error)) {
    const reload = "Reload to see these views.";
    return <NotShown project={project} query={views} reload={reload} />;
  }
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
          {actorName(view.ownerId)},{" "}
          {shortDay(calendarDay(new Date(view.updatedAt)), today)}
        </span>
      )}
    </li>
  );
  const byName = views.data.toSorted((a, b) => a.name.localeCompare(b.name));
  return (
    <ViewsPage project={project}>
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
        </section>
      )}
    />
  );
}
