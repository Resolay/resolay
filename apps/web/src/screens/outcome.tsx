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
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import {
  Suspense,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  api,
  captureSession,
  everyActorQuery,
  managesProject,
  membersQuery,
  meQuery,
  networkFailures,
  offlineMessage,
  outcomeQuery,
  outcomeTasksQuery,
  projectsQuery,
  readAfterConflict,
  statusesQuery,
} from "../api.ts";
import { boardGrouping, sortOf } from "../display-options.ts";
import { fieldErrors } from "../forms.ts";
import { useActorNames } from "../names.ts";
import {
  outcomeNotFound,
  refreshOutcomeAfterWrite,
  type ShownOutcome,
  showSavedOutcome,
} from "../outcome-cache.ts";
import {
  type ProjectTaskSearch,
  projectFilterFields,
  projectTaskSearch,
} from "../outcome-search.ts";
import { focusPageHeading, useComposeProject } from "../shell/command-host.tsx";
import { NewTask } from "../shell/list-header.tsx";
import { composing } from "../shell-keys.ts";
import {
  filtersFromSearch,
  filterTasks,
  forReader,
  hasFilters,
  searchWithFilters,
  type TaskFilters,
} from "../task-filters.ts";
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
import { NewerVersion } from "../ui/newer-version.tsx";
import { TaskFilterChips, TaskFilterMenu } from "../ui/task-filters.tsx";
import { TaskBoard, TaskList } from "../ui/task-views.tsx";
import { TitleHeading, titleInputStyle } from "../ui/title-field.tsx";
import { useDisplayOptions } from "../ui/use-display-options.ts";
import { useOnline } from "../ui/use-online.ts";
import { useToday } from "../ui/when.tsx";
import {
  keepProjectDraft,
  type ProjectDraft,
  projectDrafts,
} from "../unsent.ts";
import { NotFound } from "./not-found.tsx";
import { OutcomeUpdates } from "./outcome-updates.tsx";
import { Progress, ProgressExplanation, stateLabels } from "./outcomes.tsx";

export function OutcomeScreen({
  id,
  search,
}: {
  id: string;
  search: ProjectTaskSearch;
}) {
  const parsed = OutcomeId.safeParse(id);
  return parsed.success ? (
    <LoadedOutcome id={parsed.data} search={search} />
  ) : (
    <NotFound />
  );
}
function LoadedOutcome({
  id,
  search,
}: {
  id: OutcomeId;
  search: ProjectTaskSearch;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data, error, refetch, isFetching } = useQuery(
    outcomeQuery(me.id, id),
  );
  const online = useOnline();
  useEffect(() => {
    if (online && error && networkFailures.has(error)) void refetch();
  }, [online, error, refetch]);
  useEffect(() => {
    if (outcomeNotFound(error)) keepProjectDraft(me.id, `initiative/${id}`);
  }, [error, me.id, id]);
  const failure =
    error && !(data && networkFailures.has(error)) ? (
      <LoadError error={error} onRetry={() => void refetch()} />
    ) : null;
  const outcome = isProblem(error) && error.status < 500 ? undefined : data;
  return (
    <>
      {outcomeNotFound(error) ? <NotFound /> : failure}
      {outcome && (
        <Suspense fallback={<LoadingRows />}>
          <OutcomeDetail
            key={`${me.id}-${id}`}
            outcome={outcome}
            detail={error ? "failed" : isFetching ? "reading" : "ready"}
            search={search}
          />
        </Suspense>
      )}
      {!outcome && !failure && <LoadingRows />}
      {!outcome && error && (
        <UnavailableDrafts key={id} person={me.id} id={id} />
      )}
    </>
  );
}

function UnavailableDrafts({ person, id }: { person: ActorId; id: OutcomeId }) {
  const [discarded, discard] = useState(false);
  const drafts = projectDrafts(person).filter(({ projectSlot }) =>
    projectSlot.startsWith(`${id}/`),
  );
  if (discarded || !drafts.length) return null;
  const clear = () => {
    for (const { projectSlot } of drafts) keepProjectDraft(person, projectSlot);
    discard(true);
  };
  return (
    <section aria-label="Unsent project text" className="mx-6 mt-4">
      <pre className="whitespace-pre-wrap wrap-anywhere">
        {drafts.map(({ value }) => value).join("\n\n")}
      </pre>
      <Button onClick={clear}>Discard changes</Button>
    </section>
  );
}

type FocusAfter = { id: ProjectId; index: number; added: boolean };
type Edit = {
  body: UpdateOutcome;
  version?: number | undefined;
  focus?: FocusAfter | undefined;
  refocus?: "startOn" | "targetOn" | undefined;
  afterConflict?: (error: unknown) => Promise<Outcome | number>;
  session?: ReturnType<typeof captureSession>;
  finish?: (error: Error | null) => void;
};

function editsTeams({ body }: Edit) {
  return body.teamIds !== undefined || body.leadTeamId !== undefined;
}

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
  person: ActorId,
) {
  const projectSlot = `${outcome.id}/${field}`;
  const [draft, setDraft] = useState(() =>
    projectDrafts(person).find((text) => text.projectSlot === projectSlot),
  );
  const [error, setError] = useState<Error | null>(null);
  const sending = useRef(false);
  const online = useOnline();
  const client = useQueryClient();
  const current = outcome[field];
  const keep = (next?: ProjectDraft) => {
    keepProjectDraft(person, projectSlot, next);
    setDraft(next);
  };
  const change = (value: string) => {
    const original = draft?.original ?? current;
    keep(value === original ? undefined : { projectSlot, value, original });
    setError(null);
  };
  const value = draft && (field === "name" ? draft.value.trim() : draft.value);
  const conflict = draft && current !== draft.original && current !== value;
  const submit = (retry: boolean, original = draft?.original) => {
    if (
      !draft ||
      value === undefined ||
      sending.current ||
      disabled ||
      original === undefined ||
      (error && !retry)
    )
      return;
    if (value === current || (field === "name" && !value)) {
      keep();
      return;
    }
    if (current !== original) return;
    const pending = { ...draft, original, queued: true };
    if (!online || original !== draft.original) keep(pending);
    if (!online) return;
    const session = captureSession(client);
    sending.current = true;
    save({
      body: { [field]: value },
      version: outcome.version,
      session,
      afterConflict: async (error) => {
        const latest = await readAfterConflict(error, () =>
          client.fetchQuery(outcomeQuery(person, outcome.id)),
        );
        if (!session?.isCurrent()) throw error;
        if (latest[field] === value) return latest;
        if (latest.archivedAt || latest[field] !== original) throw error;
        return latest.version;
      },
      finish: (error) => {
        sending.current = false;
        const disconnected = error?.message === offlineMessage;
        setError(disconnected ? null : error);
        if (error && !disconnected) return;
        const next = disconnected ? pending : undefined;
        const stored = projectDrafts(person).find(
          (text) => text.projectSlot === projectSlot,
        );
        if (stored?.value === draft.value)
          keepProjectDraft(person, projectSlot, next);
        setDraft((now) => (now?.value === draft.value ? next : now));
      },
    });
  };
  const resume = useEffectEvent(() => submit(false));
  const ready = draft?.queued && online && !disabled && !conflict && !error;
  useEffect(() => {
    if (ready) resume();
  }, [ready]);
  return {
    value: draft?.value ?? current,
    dirty: draft !== undefined,
    change,
    blur: () => submit(false),
    alert: !draft ? null : outcome.archivedAt ? (
      <Button onClick={() => keep()}>Discard {field} draft</Button>
    ) : disabled ? null : conflict ? (
      <NewerVersion
        of={`project ${field}`}
        source={current}
        plain={field === "name"}
        blank={field === "name" && !value}
        onUse={() => keep()}
        onKeep={() => submit(true, current)}
      />
    ) : error ? (
      <FormAlert>
        {error.message}
        <div className="mt-2 flex flex-wrap gap-2">
          <Button onClick={() => submit(true)}>Retry save</Button>
          <Button onClick={() => keep()}>Discard changes</Button>
        </div>
      </FormAlert>
    ) : null,
  };
}

function ProjectQuickFilters({
  search,
  hasBase,
  onChange,
  onClear,
}: {
  search: ProjectTaskSearch;
  hasBase: boolean;
  onChange: (next: ProjectTaskSearch) => void;
  onClear: () => void;
}) {
  const chips = [
    ...(search.blocked
      ? ([
          ["Blocked", () => onChange({ ...search, blocked: undefined })],
        ] as const)
      : []),
    ...(search.finished === "7d"
      ? ([
          [
            "Finished in last 7 days",
            () => onChange({ ...search, finished: undefined }),
          ],
        ] as const)
      : []),
  ];
  return (
    <>
      {chips.map(([label, remove]) => (
        <span
          key={label}
          className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border border-line bg-surface py-0.5 pr-1 pl-2 text-xs text-ink"
        >
          <span>{label}</span>
          <button
            type="button"
            aria-label={`Remove ${label} filter`}
            onClick={remove}
            className="grid size-5 shrink-0 place-items-center rounded text-ink-muted hover:bg-hover hover:text-ink"
          >
            ×
          </button>
        </span>
      ))}
      {!hasBase && (
        <Button variant="ghost" className="h-7 px-2 text-xs" onClick={onClear}>
          Clear filters
        </Button>
      )}
    </>
  );
}

function inTeamPicker(add: Element | null, target: EventTarget | null) {
  if (!add || !(target instanceof Element)) return false;
  const menu = target.closest('[role="menu"]');
  return (
    add.contains(target) || menu?.getAttribute("aria-labelledby") === add.id
  );
}

function OutcomeDetail({
  outcome,
  detail,
  search,
}: {
  outcome: ShownOutcome;
  detail: "failed" | "reading" | "ready";
  search: ProjectTaskSearch;
}) {
  const teams = useSuspenseQuery(projectsQuery);
  const { data: me } = useSuspenseQuery(meQuery);
  const today = useToday();
  const actorName = useActorNames();
  const mentions = useWorkspaceMentionSource();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  const options = useDisplayOptions({ viewType: "outcomeTasks" });
  const { display } = options;
  const { data: directory } = useQuery(everyActorQuery);
  useComposeProject(undefined, outcome.archivedAt ? undefined : { outcome });
  const [removalError, setRemovalError] = useState<{
    count: number;
    teamId: string;
  } | null>(null);
  const taskTeam =
    outcome.teams.find((team) => team.key === search.tasksTeam)?.id ?? null;
  const filters = filtersFromSearch(search);
  const hasQuickFilter = Boolean(search.blocked || search.finished);
  const hasAnyFilter = hasFilters(filters) || hasQuickFilter;
  const setSearch = (next: ProjectTaskSearch) =>
    void navigate({
      to: "/project/$id",
      params: { id: outcome.id },
      search: projectTaskSearch(next),
      state: (state) => state,
      resetScroll: false,
    });
  const setFilters = (next: TaskFilters) =>
    setSearch({
      ...searchWithFilters(next),
      ...(search.blocked ? { blocked: true } : {}),
      ...(search.finished ? { finished: search.finished } : {}),
      ...(search.tasksTeam ? { tasksTeam: search.tasksTeam } : {}),
    });
  const clearAllFilters = () =>
    setSearch(search.tasksTeam ? { tasksTeam: search.tasksTeam } : {});
  const [expanded, setExpanded] = useState(false);
  const [openPicker, setOpenPicker] = useState<Picker | null>(null);
  const [dateVersion, setDateVersion] = useState<number | null>(null);
  const [focusAfter, setFocusAfter] = useState<FocusAfter | null>(null);
  const properties = useRef<HTMLDivElement>(null);
  const addTeam = useRef<HTMLButtonElement>(null);
  const leadTeam = useRef<HTMLButtonElement>(null);
  const lastChoice = useRef<{
    id: ProjectId | undefined;
    previous: ProjectId[];
  } | null>(null);
  const [teamMenuActive, setTeamMenuActive] = useState(false);
  useLayoutEffect(() => {
    const cancel = () => {
      lastChoice.current = null;
    };
    const outside = ({ target }: Event) => {
      if (!inTeamPicker(addTeam.current, target)) cancel();
    };
    const unsubscribe = router.subscribe("onBeforeNavigate", cancel);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("pointerdown", outside, true);
    return () => {
      cancel();
      unsubscribe();
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("pointerdown", outside, true);
    };
  }, [router]);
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
      false,
      filters.q,
    ),
  );
  const archivedTasks = useQuery({
    ...outcomeTasksQuery(
      me.id,
      outcome.id,
      visibleIds,
      sortOf[display.viewOrdering],
      true,
      filters.q,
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
    onMutate: (change) => {
      if (editsTeams(change)) lastChoice.current = null;
      setRemovalError(null);
      return { session: captureSession(queryClient) };
    },
    mutationFn: ({ body, version, afterConflict, session }: Edit) => {
      if (afterConflict && !session?.isCurrent())
        throw new Error("Sign in again to save the project.");
      const send = (expected = version) =>
        api.request(updateOutcomeRoute, {
          params: { id: outcome.id },
          headers: {
            "if-match": `"${expected ?? queryClient.getQueryData<Outcome>(outcomeQuery(me.id, outcome.id).queryKey)?.version ?? outcome.version}"`,
          },
          body,
        });
      return send().catch(async (error) => {
        if (!afterConflict) throw error;
        const latest = await afterConflict(error);
        return typeof latest === "number" ? send(latest) : latest;
      });
    },
    onSuccess: async (next, { finish, focus }, { session }) => {
      const { id } = outcome;
      if (focus && session?.isCurrent()) setFocusAfter(focus);
      if (
        next &&
        session?.isCurrent() &&
        (openPicker === "startOn" || openPicker === "targetOn")
      )
        setDateVersion(next.version);
      const shown = showSavedOutcome(queryClient, session, id, next, leave);
      if (session?.isCurrent()) finish?.(null);
      await shown;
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
      if (outcomeNotFound(error) && !finish) {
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
      if (
        isProblem(error, "precondition-failed") ||
        (finish && outcomeNotFound(error))
      )
        await queryClient.invalidateQueries({
          queryKey: outcomeQuery(me.id, outcome.id).queryKey,
          exact: true,
          refetchType: finish ? "all" : "active",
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
  const { data: planning } = useQuery({
    queryKey: ["initiatives-part"],
    queryFn: () => import("./initiatives.tsx"),
    staleTime: Infinity,
    gcTime: Infinity,
  });
  const online = useOnline();
  const locked = archive.isPending || outcome.archivedAt !== null;
  const lead = teams.data.find((team) => team.id === outcome.leadTeamId);
  const textDisabled = edit.isPending || locked;
  const disabled = textDisabled || !online;
  const teamsDisabled = disabled || outcome.teamsUnread;
  const addDisabled =
    locked || !teamChoices.length || (outcome.teamsUnread && !edit.isPending);
  useLayoutEffect(() => {
    if (!locked || !openPicker) return;
    setOpenPicker(null);
    setDateVersion(null);
    focusPageHeading();
  }, [locked, openPicker]);
  const rememberChoice = () => {
    if (addDisabled || (edit.isPending && editsTeams(edit.variables))) return;
    lastChoice.current = {
      id: teamChoices.length === 1 ? teamChoices[0]?.id : undefined,
      previous: visibleIds,
    };
  };
  useLayoutEffect(() => {
    const choice = lastChoice.current;
    if (!choice) return;
    if (
      locked ||
      !online ||
      detail === "failed" ||
      teams.isError ||
      focusAfter ||
      choice.previous.some((id) => !visibleIds.includes(id))
    ) {
      lastChoice.current = null;
      return;
    }
    if (detail === "reading" || teams.isFetching || edit.isPending) return;
    if (!choice.id || !visibleIds.includes(choice.id)) {
      const active = document.activeElement;
      if (addDisabled || (!openPicker && active === document.body))
        lastChoice.current = null;
      else if (inTeamPicker(addTeam.current, active)) rememberChoice();
      return;
    }
    if (
      outcome.teamsUnread ||
      teamChoices.length ||
      !teams.data.some((team) => team.id === choice.id)
    ) {
      lastChoice.current = null;
      return;
    }
    if (openPicker === "addTeam") {
      setOpenPicker(null);
      return;
    }
    if (teamMenuActive) return;
    lastChoice.current = null;
    if (openPicker || !document.activeElement?.matches("body, :disabled"))
      return;
    const remove = properties.current?.querySelector<HTMLButtonElement>(
      `[data-remove="${choice.id}"]:enabled`,
    );
    if (
      remove?.checkVisibility() &&
      !remove.closest('[inert], [aria-hidden="true"]')
    )
      remove.focus({ preventScroll: true });
  });
  const picker = (name: Picker) => ({
    open: !locked && openPicker === name,
    onOpenChange: (open: boolean) => {
      if (!(open ? !edit.isPending && !locked : openPicker === name)) return;
      if (open) (document.activeElement as HTMLElement).blur();
      if (open && name === "addTeam") rememberChoice();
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
  const name = useOutcomeText(
    outcome,
    "name",
    edit.mutate,
    textDisabled,
    me.id,
  );
  const description = useOutcomeText(
    outcome,
    "description",
    edit.mutate,
    textDisabled,
    me.id,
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
  const sevenDaysAgo = Date.now() - 7 * 86_400_000;
  const filteredTasks = filterTasks(
    visibleTasks,
    forReader(filters, me.id),
    statuses,
    today,
  ).filter(
    (task) =>
      (!search.blocked || task.isBlocked) &&
      (search.finished !== "7d" ||
        (task.completedAt !== null &&
          Date.parse(task.completedAt) >= sevenDaysAgo)),
  );
  const ordered = inDisplayOrder(filteredTasks, display);
  const rows = taskRows(ordered, statuses, me.id).filter(
    (row) =>
      display.showCompletedTasks === "all" ||
      search.finished === "7d" ||
      (row.status?.type !== "completed" && row.status?.type !== "canceled"),
  );
  const grouping =
    display.layout === "board"
      ? boardGrouping(display.taskGrouping, "statusType")
      : display.taskGrouping;
  const allGroups = groupRows(rows, grouping, {
    finishedFirst: display.orderByRecentlyFinished,
    statuses,
    activityDate: localActivityDate,
    assignee: { me: me.id, actors: directory ?? actors },
  });
  const groups =
    display.layout === "board" ? allGroups : withoutEmptyGroups(allGroups);
  const validation = [...fieldErrors(edit.error).values()][0];
  const TaskView = display.layout === "board" ? TaskBoard : TaskList;
  const canCreateTask =
    !outcome.archivedAt &&
    teams.data.some(
      ({ id, myRole }) => myRole !== null && visibleIds.includes(id),
    );
  return (
    <div className="mx-auto grid max-w-6xl grid-cols-1 gap-6 px-6 py-8 lg:grid-cols-[minmax(0,1fr)_var(--spacing-details)] lg:gap-x-10">
      <div className="grid min-w-0 content-start gap-6 lg:col-start-1 lg:row-start-1">
        <header className="flex min-w-0 items-start gap-3">
          <TitleHeading title={name.value}>
            <textarea
              aria-label="Project name"
              className={titleInputStyle}
              dir="auto"
              rows={1}
              value={name.value}
              disabled={textDisabled && !(outcome.archivedAt && name.dirty)}
              readOnly={!!outcome.archivedAt}
              onChange={(event) =>
                name.change(event.target.value.replace(/\s*\n\s*/g, " "))
              }
              onBlur={name.blur}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !composing(event.nativeEvent)) {
                  event.preventDefault();
                  event.currentTarget.blur();
                }
              }}
            />
          </TitleHeading>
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
          projectName={outcome.name}
          viewer={me.id}
          editable={!locked}
          managesLead={!!lead && !teams.isError && managesProject(lead, me)}
        />
        <section
          aria-label="Description"
          inert={textDisabled && !(outcome.archivedAt && description.dirty)}
        >
          <MarkdownEditor
            label={{ "aria-label": "Description" }}
            variant="bare"
            ref={editor}
            defaultValue={description.value}
            readOnly={!!outcome.archivedAt}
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
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            {(outcome.overdueCount ?? 0) > 0 && (
              <Link
                to="/project/$id"
                params={{ id: outcome.id }}
                search={{ due: "overdue" }}
                state={(state) => state}
                hash="project-tasks"
                className="text-danger underline"
              >
                {outcome.overdueCount} overdue
              </Link>
            )}
            {(outcome.blockedCount ?? 0) > 0 && (
              <Link
                to="/project/$id"
                params={{ id: outcome.id }}
                search={{ blocked: true }}
                state={(state) => state}
                hash="project-tasks"
                className="underline"
              >
                {outcome.blockedCount} blocked
              </Link>
            )}
            <Link
              to="/project/$id"
              params={{ id: outcome.id }}
              search={{ finished: "7d" }}
              state={(state) => state}
              hash="project-tasks"
              className="text-ink-muted underline hover:text-ink"
            >
              {outcome.completedLast7Days ?? 0} finished in last 7 days
            </Link>
          </div>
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
        {planning && (
          <planning.Initiatives
            outcome={outcome}
            members={actors}
            editable={!locked}
          />
        )}
        <section id="project-tasks" className="mt-6">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-semibold">Tasks</h2>
            <TaskFilterMenu
              availableFields={projectFilterFields}
              members={actors}
              filters={filters}
              tasks={visibleTasks}
              onChange={setFilters}
            />
            <DisplayMenu options={options} />
            {canCreateTask ? <NewTask context={{ outcome }} /> : null}
            {taskTeam ? (
              <Link
                className={buttonStyles("secondary")}
                to="/project/$id"
                params={{ id: outcome.id }}
                search={projectTaskSearch({ ...search, tasksTeam: undefined })}
                hash="project-tasks"
              >
                Show all tasks
              </Link>
            ) : null}
          </div>
          <TaskFilterChips
            availableFields={projectFilterFields}
            filters={filters}
            count={haveTasks ? rows.length : undefined}
            onChange={(next) =>
              hasFilters(next) ? setFilters(next) : clearAllFilters()
            }
            start={
              hasQuickFilter ? (
                <ProjectQuickFilters
                  search={search}
                  hasBase={hasFilters(filters)}
                  onChange={setSearch}
                  onClear={clearAllFilters}
                />
              ) : undefined
            }
          />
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
                q: filters.q,
              }}
              empty={
                hasAnyFilter ? (
                  <div className="mt-2 flex items-center gap-2 text-ink-muted">
                    <p>No matching tasks</p>
                    <Button variant="ghost" onClick={clearAllFilters}>
                      Clear filters
                    </Button>
                  </div>
                ) : (
                  <p className="mt-2 text-ink-muted">No tasks yet</p>
                )
              }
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
                onFocus={rememberChoice}
                onBlur={({ currentTarget }) => {
                  const left = currentTarget !== document.activeElement;
                  if (left && !currentTarget.disabled)
                    lastChoice.current = null;
                }}
                disabled={addDisabled}
                aria-label="Add team"
              >
                + Add team
              </MenuTrigger>
              <MenuContent
                align="start"
                onFocus={() => setTeamMenuActive(true)}
                onCloseAutoFocus={(event) => {
                  if (event.defaultPrevented) lastChoice.current = null;
                  setTeamMenuActive(false);
                }}
              >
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
