import {
  type ActorId,
  archiveOutcomeRoute,
  type Outcome,
  OutcomeId,
  type OutcomeState,
  type ProjectId,
  restoreOutcomeRoute,
  type UpdateOutcome,
  updateOutcomeRoute,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import {
  actorsQuery,
  api,
  membersQuery,
  meQuery,
  outcomeQuery,
  outcomeTasksQuery,
  projectsQuery,
  statusesQuery,
} from "../api.ts";
import {
  boardGrouping,
  type Display,
  resolveDisplay,
  sortOf,
  storedDisplay,
  untouched,
} from "../display-options.ts";
import {
  groupRows,
  localActivityDate,
  taskRows,
  withoutEmptyGroups,
} from "../task-list.ts";
import { Button, buttonStyles } from "../ui/button.tsx";
import {
  DetailDisclosure,
  Property,
  pickerTrigger,
} from "../ui/detail-properties.tsx";
import { DisplayMenu } from "../ui/display-menu.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { MarkdownEditor, useWorkspaceMentionSource } from "../ui/markdown.tsx";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu.tsx";
import { TaskBoard, TaskList } from "../ui/task-views.tsx";
import { NotFound } from "./not-found.tsx";
import { Progress, stateLabels } from "./outcomes.tsx";

export function OutcomeScreen({ id }: { id: string }) {
  const parsed = OutcomeId.safeParse(id);
  if (!parsed.success) return <NotFound />;
  return <LoadedOutcome id={parsed.data} />;
}
function LoadedOutcome({ id }: { id: OutcomeId }) {
  const query = useQuery(outcomeQuery(id));
  if (isProblem(query.error, "not-found")) return <NotFound />;
  if (query.isError)
    return (
      <LoadError error={query.error} onRetry={() => void query.refetch()} />
    );
  if (!query.data) return <LoadingRows />;
  return <OutcomeDetail key={id} outcome={query.data} />;
}
function OutcomeDetail({ outcome }: { outcome: Outcome }) {
  const { data: teams } = useSuspenseQuery(projectsQuery);
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: allActors } = useSuspenseQuery(actorsQuery);
  const mentions = useWorkspaceMentionSource();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [removalError, setRemovalError] = useState<{
    count: number;
    teamId: string;
  } | null>(null);
  const [taskTeam] = useState<string | null>(
    () =>
      outcome.teams.find(
        (team) =>
          team.key ===
          new URLSearchParams(window.location.search).get("tasksTeam"),
      )?.id ?? null,
  );
  const [display, setDisplay] = useState<Display>(() => ({
    ...resolveDisplay("myTasks", storedDisplay([]), untouched),
    showCompletedTasks: "all",
  }));
  const [expanded, setExpanded] = useState(false);
  const [name, setName] = useState(outcome.name);
  const [description, setDescription] = useState(outcome.description);
  const members = useQueries({
    queries: outcome.teams.map((team) => membersQuery(team.key)),
  });
  const actors = [
    ...new Map(
      members
        .flatMap((result) => result.data ?? [])
        .map(({ actor }) => [actor.id, actor]),
    ).values(),
  ];
  const tasks = useQuery(
    outcomeTasksQuery(outcome.id, sortOf[display.viewOrdering]),
  );
  const archivedTasks = useQuery({
    ...outcomeTasksQuery(outcome.id, sortOf[display.viewOrdering], true),
    enabled: taskTeam !== null,
  });
  const statuses = useQueries({
    queries: outcome.teams.map((team) => statusesQuery(team.key)),
  }).flatMap((result) => result.data ?? []);
  const saved = (next: Outcome | undefined) => {
    if (!next) {
      queryClient.removeQueries({
        queryKey: outcomeQuery(outcome.id).queryKey,
        exact: true,
      });
      void navigate({ to: "/projects", search: {} });
      return;
    }
    queryClient.setQueryData(outcomeQuery(outcome.id).queryKey, next);
    void queryClient.invalidateQueries({
      queryKey: ["outcomes"],
      predicate: (query) => query.queryKey[1] !== "detail",
    });
  };
  const update = useMutation({
    onMutate: () => setRemovalError(null),
    mutationFn: (body: UpdateOutcome) =>
      api.request(updateOutcomeRoute, {
        params: { id: outcome.id },
        headers: { "if-match": `"${outcome.version}"` },
        body,
      }),
    onSuccess: (next) => {
      setRemovalError(null);
      saved(next);
    },
    onError: (error) => {
      if (isProblem(error, "outcome-team-has-tasks")) {
        const problem = error.problem as typeof error.problem & {
          count?: number;
          teamId?: string;
        };
        if (
          typeof problem.count === "number" &&
          typeof problem.teamId === "string"
        )
          setRemovalError({ count: problem.count, teamId: problem.teamId });
      }
      if (isProblem(error, "precondition-failed"))
        void queryClient.invalidateQueries({
          queryKey: outcomeQuery(outcome.id).queryKey,
          exact: true,
        });
    },
  });
  const archive = useMutation({
    mutationFn: () =>
      api.request(
        outcome.archivedAt ? restoreOutcomeRoute : archiveOutcomeRoute,
        { params: { id: outcome.id } },
      ),
    onSuccess: saved,
  });
  const disabled =
    update.isPending || archive.isPending || outcome.archivedAt !== null;
  const visibleIds = outcome.teams.map((team) => team.id);
  const visibleTasks = [
    ...(tasks.data ?? []),
    ...(taskTeam ? (archivedTasks.data ?? []) : []),
  ].filter((task) => taskTeam === null || task.projectId === taskTeam);
  const rows = taskRows(visibleTasks, statuses, me.id).filter(
    (row) =>
      display.showCompletedTasks === "all" ||
      (row.status?.type !== "completed" && row.status?.type !== "canceled"),
  );
  const grouping =
    display.layout === "board"
      ? boardGrouping(display.taskGrouping)
      : display.taskGrouping;
  const allGroups = groupRows(rows, grouping, {
    statuses,
    activityDate: localActivityDate,
  });
  const groups =
    display.layout === "board" ? allGroups : withoutEmptyGroups(allGroups);
  const options = {
    view: { viewType: "myTasks" as const },
    display,
    saved: true,
    hasPersonal: false,
    change: <Key extends keyof Display>(key: Key, value: Display[Key]) =>
      setDisplay((current) => ({ ...current, [key]: value })),
    setAsDefault: () => {},
    resetToDefault: () => {},
  };
  return (
    <div className="mx-auto grid max-w-6xl grid-cols-1 gap-6 px-6 py-8 lg:grid-cols-[minmax(0,1fr)_var(--spacing-details)] lg:gap-x-10">
      <div className="grid min-w-0 content-start gap-6 lg:col-start-1 lg:row-start-1">
        <header className="flex min-w-0 items-start gap-3">
          <h1 className="min-w-0 flex-1 text-xl font-semibold tracking-tight">
            <input
              aria-label="Project name"
              className="w-full min-w-0 rounded-md bg-transparent outline-offset-2 hover:bg-hover focus:bg-hover"
              value={name}
              disabled={disabled}
              onChange={(event) => setName(event.target.value)}
              onBlur={() => {
                if (name.trim() && name.trim() !== outcome.name)
                  update.mutate({ name });
                else setName(outcome.name);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
            />
          </h1>
          <Menu>
            <MenuTrigger asChild>
              <Button
                aria-label="Project actions"
                disabled={archive.isPending || update.isPending}
              >
                ⋯
              </Button>
            </MenuTrigger>
            <MenuContent align="end">
              <MenuItem onSelect={() => archive.mutate()}>
                {outcome.archivedAt ? "Restore" : "Archive"}
              </MenuItem>
            </MenuContent>
          </Menu>
        </header>
        <section aria-label="Description" inert={disabled}>
          <MarkdownEditor
            label={{ "aria-label": "Description" }}
            variant="bare"
            defaultValue={outcome.description}
            placeholder="Add description…"
            mentions={mentions}
            onChange={setDescription}
            onBlur={() => {
              if (description !== outcome.description)
                update.mutate({ description });
            }}
          />
        </section>
        <section className="mt-6">
          <h2 className="font-semibold">Progress</h2>
          <p className="text-ink-muted">Progress of tasks in your teams</p>
          <Progress value={outcome.progress} />
          <p>
            {outcome.taskCounts.completed} of{" "}
            {outcome.taskCounts.backlog +
              outcome.taskCounts.unstarted +
              outcome.taskCounts.started +
              outcome.taskCounts.completed}{" "}
            tasks done
          </p>
          {outcome.teams.map((team) => (
            <div
              key={team.id}
              className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1"
            >
              <span className="min-w-0 break-words">
                {team.name} ({team.key})
              </span>
              <Progress value={team.progress} />
              <span>
                {team.taskCounts.completed} of{" "}
                {team.taskCounts.backlog +
                  team.taskCounts.unstarted +
                  team.taskCounts.started +
                  team.taskCounts.completed}{" "}
                tasks done
              </span>
            </div>
          ))}
        </section>
        <section id="project-tasks" className="mt-6">
          <div className="flex items-center gap-2">
            <h2 className="font-semibold">Tasks</h2>
            <DisplayMenu options={options} localOnly />
            {taskTeam ? (
              <a
                className={buttonStyles("secondary")}
                href={`${window.location.pathname}#project-tasks`}
              >
                Show all tasks
              </a>
            ) : null}
          </div>
          {tasks.isError ? (
            <LoadError
              error={tasks.error}
              onRetry={() => void tasks.refetch()}
            />
          ) : tasks.data ? (
            groups.length ? (
              display.layout === "board" ? (
                <TaskBoard
                  groups={groups}
                  presentation={{
                    fields: display,
                    statusInHeading: grouping === "status",
                    holder: "name",
                  }}
                />
              ) : (
                <TaskList
                  groups={groups}
                  presentation={{
                    fields: display,
                    statusInHeading: grouping === "status",
                    holder: "name",
                  }}
                />
              )
            ) : (
              <p className="mt-2 text-ink-muted">No tasks yet</p>
            )
          ) : (
            <LoadingRows />
          )}
        </section>
        <Link
          className="text-[13px] text-ink-muted hover:text-ink"
          to="/projects"
          search={{}}
        >
          All projects
        </Link>
      </div>
      <div className="min-w-0 lg:col-start-2 lg:row-start-1">
        <DetailDisclosure
          label="Properties"
          expanded={expanded}
          onToggle={() => setExpanded((value) => !value)}
        >
          <Property label="State">
            <Menu>
              <MenuTrigger
                className={pickerTrigger}
                disabled={disabled}
                aria-label={`State: ${stateLabels[outcome.state]}`}
              >
                <span
                  aria-hidden
                  className="size-2.5 shrink-0 rounded-full border-2 border-ink-muted"
                />
                {stateLabels[outcome.state]}
              </MenuTrigger>
              <MenuContent align="start">
                {Object.entries(stateLabels).map(([value, label]) => (
                  <MenuItem
                    key={value}
                    onSelect={() =>
                      update.mutate({ state: value as OutcomeState })
                    }
                  >
                    {label}
                  </MenuItem>
                ))}
              </MenuContent>
            </Menu>
          </Property>
          <Property label="Lead">
            <Menu>
              <MenuTrigger
                className={pickerTrigger}
                disabled={disabled}
                aria-label={`Lead: ${outcome.leadId ? (allActors.find((actor) => actor.id === outcome.leadId)?.displayName ?? "A former member") : "No lead"}`}
              >
                <span className="truncate">
                  {outcome.leadId
                    ? (allActors.find((actor) => actor.id === outcome.leadId)
                        ?.displayName ?? "A former member")
                    : "No lead"}
                </span>
              </MenuTrigger>
              <MenuContent align="start">
                <MenuItem onSelect={() => update.mutate({ leadId: null })}>
                  No lead
                </MenuItem>
                {actors.map((actor) => (
                  <MenuItem
                    key={actor.id}
                    onSelect={() =>
                      update.mutate({ leadId: actor.id as ActorId })
                    }
                  >
                    {actor.displayName}
                  </MenuItem>
                ))}
              </MenuContent>
            </Menu>
          </Property>
          {outcome.leadTeamId === null ? null : (
            <Property label="Lead team">
              <Menu>
                <MenuTrigger
                  className={pickerTrigger}
                  disabled={disabled}
                  aria-label={`Lead team: ${outcome.teams.find((team) => team.id === outcome.leadTeamId)?.name ?? "Unknown"}`}
                >
                  <span className="truncate">
                    {
                      outcome.teams.find(
                        (team) => team.id === outcome.leadTeamId,
                      )?.name
                    }
                  </span>
                </MenuTrigger>
                <MenuContent align="start">
                  {outcome.teams.map((team) => (
                    <MenuItem
                      key={team.id}
                      onSelect={() => update.mutate({ leadTeamId: team.id })}
                    >
                      {team.name} ({team.key})
                    </MenuItem>
                  ))}
                </MenuContent>
              </Menu>
            </Property>
          )}
          {(["startOn", "targetOn"] as const).map((field) => (
            <Property
              key={field}
              label={field === "startOn" ? "Start date" : "Target date"}
            >
              <input
                aria-label={field === "startOn" ? "Start date" : "Target date"}
                className={`${pickerTrigger} min-w-0`}
                type="date"
                value={outcome[field] ?? ""}
                disabled={disabled}
                onChange={(event) =>
                  update.mutate({ [field]: event.target.value || null })
                }
              />
            </Property>
          ))}
          <Property label="Teams">
            <div className="flex flex-wrap gap-1 py-1">
              {outcome.teams.map((team) => (
                <span
                  key={team.id}
                  className="inline-flex max-w-full items-center gap-1 rounded-md bg-hover px-2 py-1 text-[13px]"
                >
                  <span className="min-w-0 break-words">
                    {team.name} ({team.key})
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove ${team.name}`}
                    disabled={disabled || team.id === outcome.leadTeamId}
                    className="shrink-0 disabled:opacity-40"
                    onClick={() =>
                      update.mutate({
                        teamIds: visibleIds.filter((id) => id !== team.id),
                      })
                    }
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          </Property>
          <Property label="">
            <Menu>
              <MenuTrigger
                className={pickerTrigger}
                disabled={
                  disabled ||
                  teams.every((team) => visibleIds.includes(team.id))
                }
                aria-label="Add team"
              >
                + Add team
              </MenuTrigger>
              <MenuContent align="start">
                {teams
                  .filter((team) => !visibleIds.includes(team.id))
                  .map((team) => (
                    <MenuItem
                      key={team.id}
                      onSelect={() =>
                        update.mutate({
                          teamIds: [...visibleIds, team.id as ProjectId],
                        })
                      }
                    >
                      {team.name} ({team.key})
                    </MenuItem>
                  ))}
              </MenuContent>
            </Menu>
          </Property>
          {removalError ? (
            <FormAlert>
              Move this team's {removalError.count} tasks out of the project
              first.{" "}
              <a
                className="underline"
                href={`?tasksTeam=${encodeURIComponent(outcome.teams.find((team) => team.id === removalError.teamId)?.key ?? "")}#project-tasks`}
              >
                View tasks
              </a>
            </FormAlert>
          ) : (
            <ErrorAlert error={update.error} />
          )}
          <ErrorAlert error={archive.error} />
        </DetailDisclosure>
      </div>
    </div>
  );
}
