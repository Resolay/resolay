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
import {
  Link,
  useLocation,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  api,
  captureSession,
  managesProject,
  membersQuery,
  meQuery,
  networkFailures,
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
import { fieldErrors } from "../forms.ts";
import { useActorNames } from "../names.ts";
import {
  outcomeNotFound,
  refreshOutcomeAfterWrite,
  type ShownOutcome,
  showSavedOutcome,
} from "../outcome-cache.ts";
import { focusPageHeading, useComposeProject } from "../shell/command-host.tsx";
import { composing } from "../shell-keys.ts";
import {
  groupRows,
  inDisplayOrder,
  localActivityDate,
  taskRows,
  withoutEmptyGroups,
} from "../task-list.ts";
import { Button, buttonStyles } from "../ui/button.tsx";
import { DateField } from "../ui/date-field.tsx";
import {
  DetailDisclosure,
  Property,
  pickerTrigger,
} from "../ui/detail-properties.tsx";
import { DisplayMenu } from "../ui/display-menu.tsx";
import { useFavorite } from "../ui/favorite-button.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import {
  MarkdownEditor,
  type MarkdownEditorHandle,
  useWorkspaceMentionSource,
} from "../ui/markdown.tsx";
import {
  focusMenuCurrent,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "../ui/menu.tsx";
import { TaskBoard, TaskList } from "../ui/task-views.tsx";
import { useOnline } from "../ui/use-online.ts";
import { NotFound } from "./not-found.tsx";
import { OutcomeUpdates } from "./outcome-updates.tsx";
import { Progress, ProgressExplanation, stateLabels } from "./outcomes.tsx";

declare module "@tanstack/react-router" {
  interface HistoryState {
    outcomeDisplay?: { id: OutcomeId; value: Display };
  }
}

const defaultDisplay: Display = {
  ...resolveDisplay("myTasks", storedDisplay([]), untouched),
  showCompletedTasks: "all",
};

export function OutcomeScreen({ id }: { id: string }) {
  const parsed = OutcomeId.safeParse(id);
  if (!parsed.success) return <NotFound />;
  return <LoadedOutcome id={parsed.data} />;
}
function LoadedOutcome({ id }: { id: OutcomeId }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const query = useQuery(outcomeQuery(me.id, id));
  if (outcomeNotFound(query.error)) return <NotFound />;
  const failure =
    query.isError && !(query.data && networkFailures.has(query.error)) ? (
      <LoadError error={query.error} onRetry={() => void query.refetch()} />
    ) : null;
  if (isProblem(query.error) && query.error.status < 500) return failure;
  if (!query.data) return failure ?? <LoadingRows />;
  return (
    <>
      {failure}
      <OutcomeDetail key={`${me.id}-${id}`} outcome={query.data} />
    </>
  );
}

type FocusAfter = { id: ProjectId; index: number; added: boolean };
type Edit = {
  body: UpdateOutcome;
  version?: number | undefined;
  focus?: FocusAfter | undefined;
  refocus?: "startOn" | "targetOn" | undefined;
  finish?: (error: Error | null) => void;
};

type Picker =
  | "state"
  | "lead"
  | "leadTeam"
  | "addTeam"
  | "startOn"
  | "targetOn";

function useOutcomeText(
  outcome: Outcome,
  field: "name" | "description",
  save: (edit: Edit) => void,
  disabled: boolean,
) {
  const [draft, setDraft] = useState<{
    value: string;
    original: string;
    version: number;
    error: Error | null;
  } | null>(null);
  const current = outcome[field];
  const change = (value: string) => {
    setDraft((previous) => {
      const base = previous ?? {
        original: current,
        version: outcome.version,
        error: null,
      };
      return value === base.original && !base.error ? null : { ...base, value };
    });
  };
  const submit = (retry: boolean) => {
    if (!draft || disabled || (draft.error && !retry)) return;
    const value = field === "name" ? draft.value.trim() : draft.value;
    if (value === current || (field === "name" && !value)) {
      setDraft(null);
      return;
    }
    save({
      body: { [field]: value },
      version: retry ? outcome.version : draft.version,
      finish: (error) => setDraft(error ? { ...draft, error } : null),
    });
  };
  return {
    value: draft?.value ?? current,
    dirty: draft !== null,
    change,
    blur: () => submit(false),
    alert: draft?.error ? (
      <FormAlert>
        {isProblem(draft.error, "precondition-failed")
          ? "This project changed while you were editing. Your changes were not saved."
          : draft.error.message}
        <div className="mt-2 flex flex-wrap gap-2">
          <Button disabled={disabled} onClick={() => submit(true)}>
            Retry save
          </Button>
          <Button onClick={() => setDraft(null)}>Discard changes</Button>
        </div>
      </FormAlert>
    ) : null,
  };
}

function OutcomeDetail({ outcome }: { outcome: ShownOutcome }) {
  const teams = useSuspenseQuery(projectsQuery);
  const { data: me } = useSuspenseQuery(meQuery);
  const actorName = useActorNames();
  const mentions = useWorkspaceMentionSource();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  const savedDisplay = useLocation({
    select: ({ state }) => state.outcomeDisplay,
  });
  const display =
    savedDisplay?.id === outcome.id ? savedDisplay.value : defaultDisplay;
  useComposeProject(undefined, outcome.archivedAt ? undefined : { outcome });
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
  const [expanded, setExpanded] = useState(false);
  const [openPicker, setOpenPicker] = useState<Picker | null>(null);
  const [dateVersion, setDateVersion] = useState<number | null>(null);
  const [focusAfter, setFocusAfter] = useState<FocusAfter | null>(null);
  const properties = useRef<HTMLDivElement>(null);
  const addTeam = useRef<HTMLButtonElement>(null);
  const leadTeam = useRef<HTMLButtonElement>(null);
  const visibleIds = outcome.teams.map((team) => team.id);
  const teamChoices =
    teams.isError || teams.isFetching
      ? []
      : teams.data.filter((team) => !visibleIds.includes(team.id));
  const refusedTeam = outcome.teams.find(
    (team) => team.id === removalError?.teamId,
  );
  if (removalError && !refusedTeam) setRemovalError(null);
  const members = useQueries({
    queries: outcome.teams.map((team) => membersQuery(team.key)),
  });
  const actors = [
    ...new Map(
      members
        .flatMap((result) => result.data ?? [])
        .filter(({ actor }) => !actor.deactivatedAt)
        .map(({ actor }) => [actor.id, actor]),
    ).values(),
  ];
  const tasks = useQuery(
    outcomeTasksQuery(
      me.id,
      outcome.id,
      visibleIds,
      sortOf[display.viewOrdering],
    ),
  );
  const archivedTasks = useQuery({
    ...outcomeTasksQuery(
      me.id,
      outcome.id,
      visibleIds,
      sortOf[display.viewOrdering],
      true,
    ),
    enabled: taskTeam !== null,
  });
  const statuses = useQueries({
    queries: outcome.teams.map((team) => statusesQuery(team.key)),
  }).flatMap((result) => result.data ?? []);
  const leave = () => {
    const match = router
      .matchRoutes(router.latestLocation)
      .find((route) => route.fullPath === "/project/$id");
    if (OutcomeId.safeParse(match?.params.id).data === outcome.id)
      void navigate({ to: "/projects", search: {} });
  };
  const edit = useMutation({
    scope: { id: outcome.id },
    onMutate: () => {
      setRemovalError(null);
      return { session: captureSession(queryClient) };
    },
    mutationFn: ({ body, version }: Edit) =>
      api.request(updateOutcomeRoute, {
        params: { id: outcome.id },
        headers: {
          "if-match": `"${version ?? queryClient.getQueryData<Outcome>(outcomeQuery(me.id, outcome.id).queryKey)?.version ?? outcome.version}"`,
        },
        body,
      }),
    onSuccess: async (next, { finish, focus }, { session }) => {
      if (focus && session?.isCurrent()) setFocusAfter(focus);
      if (
        next &&
        session?.isCurrent() &&
        (openPicker === "startOn" || openPicker === "targetOn")
      )
        setDateVersion(next.version);
      await showSavedOutcome(queryClient, session, outcome.id, next, leave);
      if (session?.isCurrent()) finish?.(null);
    },
    onError: async (error, { finish, refocus }, context) => {
      const session = context?.session;
      if (!session?.isCurrent()) return;
      finish?.(error);
      if (refocus && document.activeElement?.matches("body, :disabled")) {
        const name = refocus === "startOn" ? "Start date" : "Target date";
        properties.current
          ?.querySelector<HTMLButtonElement>(`button[aria-label^="${name}: "]`)
          ?.focus();
      }
      if (outcomeNotFound(error)) {
        void queryClient.invalidateQueries({
          queryKey: projectsQuery.queryKey,
          exact: true,
        });
        await refreshOutcomeAfterWrite(queryClient, session, outcome.id, leave);
      }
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
        await queryClient.invalidateQueries({
          queryKey: outcomeQuery(me.id, outcome.id).queryKey,
          exact: true,
        });
    },
  });
  const update = (
    body: UpdateOutcome,
    focus?: FocusAfter,
    version?: number,
    refocus?: "startOn" | "targetOn",
  ) =>
    Object.entries(body).some(
      ([field, value]) => value !== outcome[field as keyof Outcome],
    )
      ? edit.mutate({ body, focus, version, refocus })
      : undefined;
  const archive = useMutation({
    onMutate: () => ({ session: captureSession(queryClient) }),
    mutationFn: (archivedAt: Outcome["archivedAt"]) =>
      api.request(archivedAt ? restoreOutcomeRoute : archiveOutcomeRoute, {
        params: { id: outcome.id },
      }),
    onSuccess: (next, _, { session }) =>
      showSavedOutcome(queryClient, session, outcome.id, next, leave),
    onError: async (error, _, context) => {
      if (outcomeNotFound(error))
        await refreshOutcomeAfterWrite(
          queryClient,
          context?.session,
          outcome.id,
          leave,
        );
    },
  });
  const online = useOnline();
  const locked = archive.isPending || outcome.archivedAt !== null;
  const lead = teams.data.find((team) => team.id === outcome.leadTeamId);
  const disabled = edit.isPending || locked || !online;
  const teamsDisabled = disabled || outcome.teamsUnread;
  const addDisabled =
    locked || !teamChoices.length || (outcome.teamsUnread && !edit.isPending);
  useLayoutEffect(() => {
    if (!locked || !openPicker) return;
    setOpenPicker(null);
    setDateVersion(null);
    focusPageHeading();
  }, [locked, openPicker]);
  const picker = (name: Picker) => ({
    open: !locked && openPicker === name,
    onOpenChange: (open: boolean) => {
      if (!(open ? !edit.isPending && !locked : openPicker === name)) return;
      if (open) (document.activeElement as HTMLElement).blur();
      setOpenPicker(open ? name : null);
      setDateVersion(open ? outcome.version : null);
    },
  });
  const menuTrigger = {
    "aria-busy": edit.isPending,
    "aria-disabled": edit.isPending,
    className: `${pickerTrigger} aria-busy:cursor-progress! aria-busy:transition-opacity aria-busy:delay-300 aria-busy:opacity-50`,
  };
  const favorite = useFavorite("outcome", outcome.id);
  const name = useOutcomeText(outcome, "name", edit.mutate, disabled);
  const description = useOutcomeText(
    outcome,
    "description",
    edit.mutate,
    disabled,
  );
  const editor = useRef<MarkdownEditorHandle>(null);
  useLayoutEffect(() => {
    if (!description.dirty) editor.current?.setMarkdown(outcome.description);
  }, [outcome.description, description.dirty]);
  useEffect(() => {
    if (!focusAfter || teamsDisabled || teams.isFetching) return;
    const index = outcome.teams.findIndex((t) => t.id === focusAfter.id);
    if (index >= 0 !== focusAfter.added) return;
    const anchor = focusAfter.added ? index : focusAfter.index;
    setFocusAfter(null);
    if (!document.activeElement?.matches("body, :disabled")) return;
    const found =
      properties.current?.querySelectorAll<HTMLButtonElement>("[data-remove]");
    const removes = found ? [...found] : [];
    (
      removes.slice(anchor).find((b) => !b.disabled) ??
      removes.findLast((b) => !b.disabled) ??
      [addTeam.current, leadTeam.current].find((b) => b && !b.disabled)
    )?.focus();
  }, [focusAfter, outcome.teams, teams.isFetching, teamsDisabled]);
  const taskError = tasks.error ?? (taskTeam ? archivedTasks.error : null);
  const haveTasks = tasks.data && (!taskTeam || archivedTasks.data);
  const visibleTasks = [
    ...(tasks.data ?? []),
    ...(taskTeam ? (archivedTasks.data ?? []) : []),
  ].filter(
    (task) =>
      visibleIds.includes(task.projectId) &&
      (taskTeam === null || task.projectId === taskTeam),
  );
  const ordered = inDisplayOrder(visibleTasks, display);
  const rows = taskRows(ordered, statuses, me.id).filter(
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
  const validation = [...fieldErrors(edit.error).values()][0];
  const TaskView = display.layout === "board" ? TaskBoard : TaskList;
  const options = {
    view: { viewType: "myTasks" as const },
    display,
    saved: true,
    change: (changes: Partial<Display>) =>
      void navigate({
        to: ".",
        search: true,
        hash: true,
        state: (state) => ({
          ...state,
          outcomeDisplay: { id: outcome.id, value: { ...display, ...changes } },
        }),
        replace: true,
        resetScroll: false,
      }),
  };
  return (
    <div className="mx-auto grid max-w-6xl grid-cols-1 gap-6 px-6 py-8 lg:grid-cols-[minmax(0,1fr)_var(--spacing-details)] lg:gap-x-10">
      <div className="grid min-w-0 content-start gap-6 lg:col-start-1 lg:row-start-1">
        <header className="flex min-w-0 items-start gap-3">
          <h1 className="min-w-0 flex-1 text-xl font-semibold tracking-tight">
            <input
              aria-label="Project name"
              className="w-full min-w-0 rounded-md bg-transparent outline-offset-2 hover:bg-hover focus:bg-hover"
              value={name.value}
              disabled={disabled}
              onChange={(event) => name.change(event.target.value)}
              onBlur={name.blur}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !composing(event.nativeEvent))
                  event.currentTarget.blur();
              }}
            />
          </h1>
          {favorite.star}
          {outcome.leadTeamId ? (
            <Menu write>
              <MenuTrigger asChild>
                <Button
                  aria-label="Project actions"
                  disabled={archive.isPending || edit.isPending}
                >
                  ⋯
                </Button>
              </MenuTrigger>
              <MenuContent align="end">
                <MenuItem onSelect={() => archive.mutate(outcome.archivedAt)}>
                  {outcome.archivedAt ? "Restore" : "Archive"}
                </MenuItem>
              </MenuContent>
            </Menu>
          ) : null}
        </header>
        {name.alert}
        {favorite.alert}
        <ErrorAlert error={archive.error} />
        <OutcomeUpdates
          id={outcome.id}
          viewer={me.id}
          editable={!locked}
          managesLead={!!lead && !teams.isError && managesProject(lead, me)}
        />
        <section aria-label="Description" inert={disabled}>
          <MarkdownEditor
            label={{ "aria-label": "Description" }}
            variant="bare"
            ref={editor}
            defaultValue={description.value}
            placeholder="Add description…"
            mentions={mentions}
            onChange={description.change}
            onBlur={description.blur}
          />
          {description.alert}
        </section>
        <section className="mt-6">
          <h2 className="font-semibold">Progress</h2>
          <ProgressExplanation />
          <Progress name={outcome.name} value={outcome.progress} />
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
              <Progress
                name={`${team.name} (${team.key})`}
                value={team.progress}
              />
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
          {taskError && !(haveTasks && networkFailures.has(taskError)) ? (
            <LoadError
              error={taskError}
              onRetry={() => {
                void tasks.refetch();
                if (taskTeam) void archivedTasks.refetch();
              }}
            />
          ) : haveTasks ? (
            <TaskView
              groups={groups}
              presentation={{
                fields: display,
                statusInHeading: grouping === "status",
                holder: "name",
              }}
              empty={<p className="mt-2 text-ink-muted">No tasks yet</p>}
            />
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
      <div ref={properties} className="min-w-0 lg:col-start-2 lg:row-start-1">
        <DetailDisclosure
          label="Properties"
          expanded={expanded}
          onToggle={() => setExpanded((value) => !value)}
        >
          <Property label="State">
            <Menu write {...picker("state")}>
              <MenuTrigger
                {...menuTrigger}
                disabled={locked}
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
                    onSelect={() => update({ state: value as OutcomeState })}
                  >
                    {label}
                  </MenuItem>
                ))}
              </MenuContent>
            </Menu>
          </Property>
          <Property label="Lead">
            <Menu write {...picker("lead")}>
              <MenuTrigger
                {...menuTrigger}
                disabled={locked}
                aria-label={`Lead: ${outcome.leadId ? actorName(outcome.leadId) : "No lead"}`}
              >
                <span className="truncate">
                  {outcome.leadId ? actorName(outcome.leadId) : "No lead"}
                </span>
              </MenuTrigger>
              <MenuContent
                align="start"
                onFocus={(event) => {
                  const menu = event.currentTarget;
                  if (event.target !== menu) return;
                  event.preventDefault();
                  menu.querySelector<HTMLElement>("[aria-current]")?.focus();
                }}
              >
                <MenuItem onSelect={() => update({ leadId: null })}>
                  No lead
                </MenuItem>
                {actors.map((actor) => (
                  <MenuItem
                    key={actor.id}
                    ref={
                      actor.id === outcome.leadId ? focusMenuCurrent : undefined
                    }
                    current={actor.id === outcome.leadId}
                    onSelect={() => update({ leadId: actor.id as ActorId })}
                  >
                    <span className="truncate">{actor.displayName}</span>
                  </MenuItem>
                ))}
              </MenuContent>
            </Menu>
          </Property>
          {outcome.leadTeamId === null ? null : (
            <Property label="Lead team">
              <Menu write {...picker("leadTeam")}>
                <MenuTrigger
                  {...menuTrigger}
                  ref={leadTeam}
                  disabled={locked}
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
                      onSelect={() => update({ leadTeamId: team.id })}
                    >
                      {team.name} ({team.key})
                    </MenuItem>
                  ))}
                </MenuContent>
              </Menu>
            </Property>
          )}
          {(["startOn", "targetOn"] as const).map((field) => {
            const name = field === "startOn" ? "Start date" : "Target date";
            return (
              <Property key={field} label={name}>
                <DateField
                  name={name}
                  date={outcome[field]}
                  {...picker(field)}
                  busy={edit.isPending}
                  disabled={locked}
                  onChange={(date) =>
                    update(
                      { [field]: date },
                      undefined,
                      openPicker === field
                        ? (dateVersion ?? outcome.version)
                        : undefined,
                      field,
                    )
                  }
                />
              </Property>
            );
          })}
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
                    data-remove={team.id}
                    disabled={teamsDisabled || team.id === outcome.leadTeamId}
                    className="hit-area shrink-0 disabled:opacity-40"
                    onClick={() =>
                      update(
                        { teamIds: visibleIds.filter((id) => id !== team.id) },
                        {
                          id: team.id,
                          index: visibleIds.indexOf(team.id),
                          added: false,
                        },
                      )
                    }
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          </Property>
          <Property label="">
            <Menu write {...picker("addTeam")}>
              <MenuTrigger
                {...menuTrigger}
                ref={addTeam}
                disabled={addDisabled}
                aria-label="Add team"
              >
                + Add team
              </MenuTrigger>
              <MenuContent align="start">
                {teamChoices.map((team) => (
                  <MenuItem
                    key={team.id}
                    onSelect={() =>
                      update(
                        { teamIds: [...visibleIds, team.id as ProjectId] },
                        { id: team.id, index: -1, added: true },
                      )
                    }
                  >
                    {team.name} ({team.key})
                  </MenuItem>
                ))}
              </MenuContent>
            </Menu>
          </Property>
          {removalError && refusedTeam ? (
            <FormAlert>
              Move this team's {removalError.count} tasks out of the project
              first.{" "}
              <a
                className="underline"
                href={`?tasksTeam=${encodeURIComponent(refusedTeam.key)}#project-tasks`}
              >
                View tasks
              </a>
            </FormAlert>
          ) : !edit.variables?.finish &&
            !isProblem(edit.error, "outcome-team-has-tasks") ? (
            validation ? (
              <FormAlert>{validation}</FormAlert>
            ) : (
              <ErrorAlert error={edit.error} />
            )
          ) : null}
        </DetailDisclosure>
      </div>
    </div>
  );
}
