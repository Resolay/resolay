import {
  createFavoriteRoute,
  createWorkspaceViewRoute,
  deleteWorkspaceViewRoute,
  getWorkspaceViewRoute,
  listLabelsRoute,
  listOutcomesRoute,
  listProjectsRoute,
  listTasksRoute,
  listWorkspaceViewsRoute,
  type Project,
  type ProjectKey,
  previewWorkspaceViewRoute,
  type StatusType,
  type UpdateWorkspaceView,
  updateWorkspaceViewRoute,
  ViewId,
  viewPreferencesOf,
  type WorkspaceView,
  WorkspaceViewFilter,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  type QueryState,
  type UseQueryResult,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { DropdownMenu } from "radix-ui";
import type { ReactNode } from "react";
import {
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import {
  api,
  everyActorQuery,
  meQuery,
  networkFailures,
  ReloadNeeded,
  workspaceReads,
  workspaceStatusesQuery,
  workspaceTaskClient,
  workspaceTaskReads,
} from "../api.ts";
import { type Display, displayViews } from "../display-options.ts";
import { favoritesQuery, useFavoriteChange } from "../favorites.ts";
import { problemMessage } from "../problem-message.ts";
import {
  applyWorkspacePatch,
  groupingChoice,
  patchWorkspaceFilter,
  readWorkspaceDraft,
  readWorkspaceOrder,
  type WorkspaceDraft,
  type WorkspaceGrouping,
  workspaceFieldEditable,
  workspaceFields,
  workspaceFilterControls,
  workspaceFilterFromAddress,
  workspaceFilterOf,
  workspaceGroupingOf,
  workspaceGroupings,
  workspaceOrderOf,
} from "../saved-view.ts";
import { currentSession } from "../session-tabs.ts";
import { useCommandHost, useComposeProject } from "../shell/command-host.tsx";
import { headerLink, ListHeader } from "../shell/list-header.tsx";
import type { FilterKey, TaskFilters } from "../task-filters.ts";
import {
  displaySort,
  groupByProject,
  groupRows,
  localActivityDate,
  statusTypeGroups,
  taskRows,
  uniqueById,
} from "../task-list.ts";
import { Button } from "../ui/button.tsx";
import { Chevron } from "../ui/chevron.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { OrderMenu } from "../ui/display-menu.tsx";
import { isClosed } from "../ui/elapsed.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { useFavorite } from "../ui/favorite-button.tsx";
import { FormAlert } from "../ui/form-alert.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuTrigger,
} from "../ui/menu.tsx";
import { SaveView, ViewForm } from "../ui/save-view.tsx";
import { TaskFilterChips, TaskFilterMenu } from "../ui/task-filters.tsx";
import { TaskBoard, TaskList } from "../ui/task-views.tsx";
import { onConnectivityChange } from "../ui/use-online.ts";
import { useDeferredReturnFocus } from "../ui/use-return-focus.ts";
import { UndoNotice } from "./inbox.tsx";

export type WorkspaceSearch = {
  layout?: "list" | "board" | undefined;
  group?: WorkspaceGrouping | undefined;
  filter?: unknown;
  draft?: unknown;
  order?: unknown;
  fields?: unknown;
  completed?: Display["showCompletedTasks"] | undefined;
};

declare module "@tanstack/react-router" {
  interface HistoryState {
    filterSave?: string;
  }
}

const savedFrom = (
  state: { __TSR_key?: string; filterSave?: string },
  entry: string | undefined,
) => !!entry && [state.__TSR_key, state.filterSave].includes(entry);

const savingState =
  (saving: string | undefined) => (state: Parameters<typeof savedFrom>[0]) =>
    saving && savedFrom(state, saving) ? { filterSave: saving } : {};

const viewChoices =
  "flex min-w-0 flex-wrap items-center gap-1 rounded-md border border-line bg-surface p-0.5";

const viewsPath = "/views/{-$id}" as const;
const allTeams = { to: viewsPath, params: { id: undefined }, search: {} };
const workspaceViewKey = (id: string | undefined) =>
  ["views", "workspace", id] as const;
const workspaceListKey = ["views", "workspace-list"] as const;
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

function viewLink(
  label: string,
  current: WorkspaceSearch,
  choice: Pick<WorkspaceSearch, "layout" | "group">,
  id: string | undefined,
  saving: string | undefined,
) {
  const search = { ...current, ...choice };
  const chosen =
    search.layout === current.layout && search.group === current.group;
  return (
    <Link
      key={label}
      to={viewsPath}
      params={{ id }}
      className={headerLink}
      search={search}
      state={(state) => (chosen ? state : savingState(saving)(state))}
      activeOptions={{ exact: true }}
    >
      {label}
    </Link>
  );
}

const workspaceFieldChoices = viewPreferencesOf.allTasks
  .pick({ fieldPriority: true, fieldTimeInStatus: true })
  .strip();
type FieldChoices = ReturnType<typeof workspaceFieldChoices.parse>;
const readFields = (fields: unknown) =>
  workspaceFieldChoices.safeParse(fields).data;

function fieldsUnlike(
  fields: FieldChoices | undefined,
  base: FieldChoices = {},
) {
  const unlike = Object.entries(fields ?? {}).filter(
    ([key, shown]) => base[key as keyof FieldChoices] !== shown,
  );
  return unlike.length ? readFields(Object.fromEntries(unlike)) : undefined;
}

const sharedDisplayOf = (view: WorkspaceView | undefined) =>
  ({ ...displayViews.allTasks.builtIn, ...view?.display }) as Display;
const savedDisplayOf = (view: WorkspaceView | undefined) =>
  ({ ...sharedDisplayOf(view), ...view?.personalDisplay }) as Display;

const storedGroupingOf = (display: WorkspaceView["display"] | undefined) =>
  display?.taskGrouping === "none" && display.groupByProject
    ? "project"
    : (display?.taskGrouping ?? "statusType");
const savedGroupingOf = (view: WorkspaceView | undefined) =>
  storedGroupingOf(
    view?.personalDisplay?.taskGrouping ? view.personalDisplay : view?.display,
  );

type WorkspaceLocation = { search: WorkspaceSearch; id: string | undefined };
export function WorkspaceViews({ search, id }: WorkspaceLocation) {
  const online = useSyncExternalStore(
    onConnectivityChange,
    () => navigator.onLine,
  );
  useComposeProject(undefined, { chooseTeam: true });
  useDeferredReturnFocus();
  return (
    <div className="min-w-0 px-2 py-6 md:px-4">
      {online ? (
        <ReadableTasks search={search} id={id} />
      ) : (
        <>
          <WorkspaceHeader search={search} id={id} />
          <EmptyState title="Connect to use workspace views." />
        </>
      )}
    </div>
  );
}

function WorkspaceHeader({
  search,
  id,
  controls,
  view,
  titleControl,
  saving,
}: {
  search: WorkspaceSearch;
  id: string | undefined;
  view?: WorkspaceView;
  controls?: ReactNode;
  titleControl?: ReactNode;
  saving?: string | undefined;
}) {
  const known = !id || !!view;
  const savedLayout =
    known && (view?.display.layout === "list" ? "list" : "board");
  const savedGroup = known && savedGroupingOf(view);
  return (
    <ListHeader
      title={view?.name ?? (id ? "Workspace view" : "All teams")}
      titleControl={titleControl}
      note={null}
      controls={controls}
      links={
        <>
          <fieldset aria-label="Layout" className={viewChoices}>
            {viewLink(
              "List",
              search,
              {
                layout:
                  savedLayout === "list" && search.layout !== "list"
                    ? undefined
                    : "list",
              },
              id,
              saving,
            )}
            {viewLink(
              "Board",
              search,
              {
                layout:
                  savedLayout === "board" && search.layout !== "board"
                    ? undefined
                    : "board",
              },
              id,
              saving,
            )}
          </fieldset>
          <fieldset aria-label="Group by" className={viewChoices}>
            <span
              aria-hidden="true"
              className="px-1.5 text-[13px] text-ink-muted"
            >
              Group by
            </span>
            {workspaceGroupings.map(([group, label]) =>
              viewLink(
                label,
                search,
                {
                  group:
                    savedGroup === group &&
                    search.group !== group &&
                    !(saving && search.group)
                      ? undefined
                      : group,
                },
                id,
                saving,
              ),
            )}
          </fieldset>
        </>
      }
    />
  );
}

const refusedReads = new WeakMap<object, number>();
const continuationErrors = new WeakSet<Error>();

function blocksRead({
  data,
  dataUpdatedAt,
  error,
  isError,
}: UseQueryResult<object>) {
  if (!isError) return false;
  if (!data) return true;
  const temporary =
    networkFailures.has(error) ||
    continuationErrors.has(error) ||
    (isProblem(error) && error.status >= 500);
  if (!temporary) refusedReads.set(data, dataUpdatedAt);
  return refusedReads.get(data) === dataUpdatedAt;
}

function ReadableTasks(at: WorkspaceLocation) {
  const { search, id } = at;
  const teams = useQuery({
    queryKey: ["projects", "workspace-views"],
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) =>
      workspaceReads.requestAll(listProjectsRoute, {
        query: { limit: 200 },
        signal,
      }),
    refetchInterval: 30_000,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
  });
  const blocked = blocksRead(teams);
  if (blocked || !teams.data || !teams.isFetchedAfterMount)
    return (
      <>
        <WorkspaceHeader search={search} id={id} />
        {blocked ? (
          <LoadError error={teams.error} onRetry={() => void teams.refetch()} />
        ) : (
          <LoadingRows />
        )}
      </>
    );
  const access = teams.data
    .map(
      ({ id, key, myRole, visibility }) =>
        `${id}:${key}:${myRole}:${visibility}`,
    )
    .join(",");
  return (
    <OpenWorkspaceView
      key={JSON.stringify([access, id])}
      teams={teams.data}
      {...at}
    />
  );
}

function OpenWorkspaceView(at: WorkspaceLocation & { teams: Project[] }) {
  const id = ViewId.safeParse(at.id).data;
  const view = useQuery<WorkspaceView & { savedDraft?: string }>({
    queryKey: workspaceViewKey(id),
    enabled: !!id,
    gcTime: 0,
    retry: false,
    refetchInterval: 30_000,
    refetchOnMount: "always",
    queryFn: ({ signal }) =>
      workspaceReads.request(getWorkspaceViewRoute, {
        params: { id: ViewId.parse(id) },
        signal,
      }),
  });
  const found = view.data;
  if (
    at.id &&
    (!id ||
      isProblem(view.error, "not-found") ||
      isProblem(view.error, "forbidden"))
  )
    return (
      <>
        <WorkspaceHeader search={at.search} id={at.id} />
        <EmptyState
          title="This view does not exist, or you cannot open it."
          action={<Link {...allTeams}>All teams</Link>}
        />
      </>
    );
  const base = WorkspaceViewFilter.safeParse(found?.filter ?? []);
  const draft = readWorkspaceDraft(at.search.draft);
  if (!base.success || !draft.success || (found && found.id !== id))
    return (
      <EmptyState
        title="Reload to use this view."
        action={<Link {...allTeams}>All teams</Link>}
      />
    );
  if (id && (blocksRead(view) || !found || !view.isFetchedAfterMount))
    return (
      <>
        <WorkspaceHeader search={at.search} id={at.id} />
        {view.error ? (
          <LoadError error={view.error} onRetry={() => void view.refetch()} />
        ) : (
          <LoadingRows />
        )}
      </>
    );
  const draftSaved = found?.savedDraft === JSON.stringify(draft.data);
  return (
    <WorkspaceFilters
      {...at}
      {...{
        view: found,
        base: base.data,
        draft: draftSaved ? undefined : draft.data,
      }}
    />
  );
}

type NamesRead = {
  state: Pick<QueryState, "status" | "dataUpdatedAt" | "errorUpdatedAt">;
};
const namesDue = ({ dataUpdatedAt, errorUpdatedAt }: NamesRead["state"]) =>
  Math.max(dataUpdatedAt, errorUpdatedAt) + 30_000 - Date.now();

function useWorkspaceWrite(id: ViewId | undefined) {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async ({
      body,
      version,
    }: {
      body?: UpdateWorkspaceView | undefined;
      version: number;
      savedDraft?: string | undefined;
      entry?: string | undefined;
    }) => {
      const params = { id: ViewId.parse(id) };
      const headers = { "if-match": `"${version}"` };
      return body
        ? api.request(updateWorkspaceViewRoute, { params, headers, body })
        : api.request(deleteWorkspaceViewRoute, { params, headers });
    },
    onSuccess: async (saved, { savedDraft }) => {
      if (saved) {
        await cache.cancelQueries({ queryKey: workspaceViewKey(id) });
        cache.setQueryData(workspaceViewKey(id), { ...saved, savedDraft });
      }
      void cache.invalidateQueries({ queryKey: workspaceListKey });
      void cache.invalidateQueries(favoritesQuery);
    },
    onError: (error) =>
      isProblem(error, "precondition-failed") || isProblem(error, "not-found")
        ? cache.invalidateQueries({ queryKey: workspaceViewKey(id) })
        : undefined,
  });
}

function WorkspaceFilters({
  teams,
  search,
  view,
  base,
  draft,
}: WorkspaceLocation & {
  teams: Project[];
  view: WorkspaceView | undefined;
  base: WorkspaceViewFilter;
  draft: WorkspaceDraft | undefined;
}) {
  const scope = useId();
  const navigate = useNavigate();
  const router = useRouter();
  const cache = useQueryClient();
  const id = view?.id;
  const write = useWorkspaceWrite(id);
  const saving = write.isPending ? write.variables.entry : undefined;
  const go = (
    search: WorkspaceSearch | ((latest: WorkspaceSearch) => WorkspaceSearch),
    replace = false,
  ) =>
    navigate({
      from: viewsPath,
      to: viewsPath,
      params: { id },
      search,
      replace,
      resetScroll: false,
      state: savingState(saving),
    });
  const { data: me } = useQuery(meQuery);
  const favorite = useFavoriteChange("new-workspace-view");
  const sent = write.variables?.body;
  const refused =
    isProblem(write.error, "forbidden") && !!(sent?.filter || sent?.display);
  const { announce } = useCommandHost();
  const plain = workspaceFilterFromAddress(search.filter);
  const shown = view
    ? draft
      ? applyWorkspacePatch(base, draft)
      : base
    : (plain ?? []);
  const fixed = shown.filter(
    (condition) =>
      !condition.values.length || !workspaceFieldEditable(condition),
  );
  const filters = workspaceFilterControls(
    shown.filter((condition) => !fixed.includes(condition)),
  );
  const layout =
    search.layout ?? (view?.display.layout === "list" ? "list" : "board");
  const savedGroup = savedGroupingOf(view);
  const group = search.group ?? workspaceGroupingOf(savedGroup) ?? "statusType";
  const regrouped = !!search.group && group !== savedGroup;
  const timeZone = view?.timeZone ?? browserZone();
  const sharedDisplay = sharedDisplayOf(view);
  const savedDisplay = savedDisplayOf(view);
  const fields = readFields(search.fields);
  const changedFields = fieldsUnlike(fields, savedDisplay);
  const display = {
    ...savedDisplay,
    ...readWorkspaceOrder(search.order),
    ...(search.completed && { showCompletedTasks: search.completed }),
    ...fields,
  } as Display;
  const completed = display.showCompletedTasks;
  const completedChanged = completed !== savedDisplay.showCompletedTasks;
  const ordered = displaySort(display) !== displaySort(savedDisplay);
  const changed = ordered || regrouped || completedChanged || !!changedFields;
  const chooseDisplay = (changes: Partial<Display>) => {
    const toggled = fieldsUnlike(readFields(changes));
    if (toggled) {
      void go({
        ...search,
        fields: fieldsUnlike(
          { ...fields, ...toggled },
          saving ? undefined : savedDisplay,
        ),
      });
      return;
    }
    const next = { ...display, ...changes };
    if (write.isPending && displaySort(next) !== displaySort(display)) return;
    const shown = next.showCompletedTasks;
    const asSaved = shown === savedDisplay.showCompletedTasks;
    const unchanged = displaySort(next) === displaySort(savedDisplay);
    void go(
      {
        ...search,
        completed: asSaved && !write.isPending ? undefined : shown,
        order: unchanged ? undefined : workspaceOrderOf(next),
      },
      !!search.order && shown === completed,
    );
  };
  const [labelTeams, setLabelTeams] = useState<ProjectKey[]>();
  const [readProjects, setReadProjects] = useState(false);
  const picked = filters.team ?? [];
  const excluded = filters.not.includes("team");
  const allowed = teams.filter(
    ({ id }) => !picked.length || picked.includes(id) !== excluded,
  );
  const resolveLabels = filters.label.some((id) => id !== "none");
  const { data: people } = useQuery(everyActorQuery);
  const projectLists = useQueries({
    queries: [false, true].map((archived) => ({
      queryKey: ["outcomes", "workspace-views", scope, archived],
      enabled: readProjects || !!filters.project.length || group === "project",
      staleTime: ({ state }: NamesRead) =>
        group === "project" && state.status === "success" && namesDue(state) > 0
          ? ("static" as const)
          : 30_000,
      refetchInterval: ({ state }: NamesRead) =>
        group === "project" && Math.max(1_000, namesDue(state)),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        workspaceReads.requestAll(listOutcomesRoute, {
          query: { limit: 200, archived: archived ? "true" : "false" },
          signal,
        }),
    })),
  });
  const labelLists = useQueries({
    queries: [
      undefined,
      ...allowed.filter(
        ({ key }) =>
          resolveLabels || (picked.length > 0 && labelTeams?.includes(key)),
      ),
    ].map((team) => ({
      queryKey: ["labels", "workspace-views", scope, team?.key],
      enabled: resolveLabels || !!labelTeams,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        workspaceReads
          .requestAll(listLabelsRoute, {
            query: { project: team?.key, limit: 200 },
            signal,
          })
          .then((labels) =>
            labels
              .filter(({ projectId }) => projectId === (team?.id ?? null))
              .map(
                ({ id, name }) =>
                  [id, team ? `${team.key} / ${name}` : name] as const,
              ),
          ),
    })),
  });
  const choices = {
    team: teams.map(({ id, name }) => [id, name] as const),
    statusType: statusTypeGroups.map(
      ({ type, label }) => [type, label] as const,
    ),
    label: [
      ...new Map(
        labelLists.flatMap((query) => (query.isSuccess ? query.data : [])),
      ),
    ],
    project: projectLists.flatMap((query) =>
      query.isSuccess
        ? query.data.map(({ id, name }) => [id, name] as const)
        : [],
    ),
  };
  const edit = (next: WorkspaceViewFilter) => {
    if (write.isPending) return;
    if (!view) {
      void go({ ...search, filter: next.length ? next : undefined });
      return;
    }
    const patch = patchWorkspaceFilter(base, next);
    void go({
      ...search,
      draft:
        patch.filter.length || patch.removeFields.length
          ? { ...patch, version: view.version }
          : undefined,
    });
  };
  const onFieldOpen = (field: FilterKey) => {
    if (field === "label")
      setLabelTeams(picked.length ? allowed.map(({ key }) => key) : []);
    if (field === "project") setReadProjects(true);
  };
  const props = {
    filters,
    choices,
    onChange: (next: TaskFilters) =>
      edit([...workspaceFilterOf(next), ...fixed]),
    availableFields: workspaceFields.filter(
      (field) => !fixed.some((condition) => condition.field === field),
    ),
  };
  const save = (
    <SaveView
      label={view ? "Save as new view" : "Save view"}
      sidebar
      create={async ({ name }, key, sidebar) => {
        const saved = await api.request(createWorkspaceViewRoute, {
          headers: { "idempotency-key": key },
          body: {
            name,
            filter: shown,
            timeZone,
            display: {
              layout,
              ...groupingChoice(group),
              showCompletedTasks: completed,
              ...readFields(display),
              ...workspaceOrderOf(display),
            },
          },
        });
        if (sidebar) {
          try {
            await favorite.mutateAsync(() =>
              api.request(createFavoriteRoute, {
                body: { type: "view", id: saved.id },
              }),
            );
          } catch {
            announce(
              "The view was saved. It could not be added to Favorites.",
              true,
            );
          }
        }
        void cache.invalidateQueries({ queryKey: workspaceListKey });
        return saved;
      }}
      openSaved={(id) =>
        navigate({ to: viewsPath, params: { id }, search: {} })
      }
    />
  );
  const saveChanges = (forEveryone: boolean) => {
    if (!view) return;
    const changes =
      forEveryone && draft ? patchWorkspaceFilter(base, shown) : undefined;
    const filtered = !!(changes?.filter.length || changes?.removeFields.length);
    const choice = changed
      ? {
          ...(ordered && workspaceOrderOf(display)),
          ...(regrouped && groupingChoice(group)),
          ...(completedChanged && { showCompletedTasks: completed }),
          ...changedFields,
        }
      : undefined;
    const sharedAlready =
      (!ordered || displaySort(display) === displaySort(sharedDisplay)) &&
      (!regrouped || group === storedGroupingOf(view.display)) &&
      (!completedChanged || completed === sharedDisplay.showCompletedTasks) &&
      !fieldsUnlike(changedFields, sharedDisplay);
    const body = {
      ...(draft &&
        filtered && {
          filter: draft.filter,
          removeFields: draft.removeFields,
        }),
      ...(choice && {
        personalDisplay: choice,
        ...(forEveryone && { saveTogether: true }),
      }),
      ...(choice &&
        forEveryone &&
        !sharedAlready && {
          display: {
            ...view.display,
            ...choice,
          } as UpdateWorkspaceView["display"],
        }),
    };
    if (!Object.keys(body).length)
      return void go({ ...search, draft: undefined }, true);
    const session = currentSession();
    const { pathname, state } = router.latestLocation;
    const entry = state.__TSR_key;
    const savedDraft = forEveryone && draft ? JSON.stringify(draft) : undefined;
    write.mutate(
      {
        body,
        version: view.version,
        savedDraft,
        entry,
      },
      {
        onSettled: (_, error) => {
          const latest = router.latestLocation;
          if (session !== currentSession() || latest.pathname !== pathname)
            return;
          const saved = !error && savedFrom(latest.state, entry);
          const kept = readWorkspaceDraft(latest.search.draft);
          const dropDraft =
            saved && !!savedDraft && JSON.stringify(kept.data) === savedDraft;
          const dropOrder = saved && ordered;
          const dropGroup =
            saved && regrouped && latest.search.group === search.group;
          const dropCompleted =
            saved &&
            completedChanged &&
            latest.search.completed === search.completed;
          const inLink = readFields(latest.search.fields);
          const unsaved = fieldsUnlike(
            inLink,
            savedDisplayOf(cache.getQueryData(workspaceViewKey(id))),
          );
          const dropFields = JSON.stringify(inLink) !== JSON.stringify(unsaved);
          if (
            dropDraft ||
            dropOrder ||
            dropGroup ||
            dropCompleted ||
            dropFields
          )
            void go(
              (at) => ({
                ...at,
                ...(dropDraft && { draft: undefined }),
                ...(dropOrder && { order: undefined }),
                ...(dropGroup && { group: undefined }),
                ...(dropCompleted && { completed: undefined }),
                ...(dropFields && { fields: unsaved }),
              }),
              true,
            );
        },
      },
    );
  };
  const preview = !view || draft ? shown : undefined;
  return (
    <>
      <WorkspaceHeader
        search={search}
        id={id}
        {...(view && { view })}
        saving={saving}
        titleControl={<WorkspaceViewMenu view={view} />}
        controls={
          <>
            {save}
            {view && (
              <WorkspaceActions
                view={view}
                write={write}
                admin={
                  me?.workspaceRole === "admin" || me?.workspaceRole === "owner"
                }
                owns={view.ownerId === me?.id}
              />
            )}
            <TaskFilterMenu
              {...props}
              choices={
                picked.length
                  ? choices
                  : {
                      ...choices,
                      label: labelLists[0]?.isSuccess ? labelLists[0].data : [],
                    }
              }
              members={people ?? []}
              onFieldOpen={onFieldOpen}
              allowText={!fixed.some(({ field }) => field === "text")}
              saved
            />
            <OrderMenu display={display} onChange={chooseDisplay} />
          </>
        }
      />
      <TaskFilterChips
        {...props}
        count={undefined}
        fixed={fixed}
        clear={() => edit([])}
        removeFixed={(field) => edit(shown.filter((c) => c.field !== field))}
        pendingNames={{
          label: labelLists.some((query) => !query.isSuccess),
          project: projectLists.some((query) => !query.isSuccess),
        }}
      >
        {view && (draft || changed) && (
          <div className="flex gap-2">
            {!refused && (
              <Button
                disabled={write.isPending}
                onClick={() => saveChanges(true)}
              >
                Save
              </Button>
            )}
            {changed && (
              <Button
                disabled={write.isPending}
                onClick={() => saveChanges(false)}
              >
                Save for me
              </Button>
            )}
            <Button
              variant="ghost"
              disabled={write.isPending}
              onClick={() =>
                void go({
                  ...search,
                  draft: undefined,
                  order: undefined,
                  group: undefined,
                  completed: undefined,
                  fields: undefined,
                })
              }
            >
              Reset
            </Button>
          </div>
        )}
      </TaskFilterChips>
      {view &&
        ((draft && draft.version !== view.version) ||
          (changed && isProblem(write.error, "precondition-failed"))) && (
          <FormAlert>
            This view changed meanwhile. Your changes are shown on top of the
            newest version.
          </FormAlert>
        )}
      {(draft || changed) &&
        write.error &&
        (sent?.filter ||
          sent?.removeFields ||
          sent?.display ||
          sent?.personalDisplay) &&
        !isProblem(write.error, "precondition-failed") && (
          <FormAlert>{problemMessage(write.error)}</FormAlert>
        )}
      {!view && !plain && (
        <FormAlert>This link has a filter that does not work here.</FormAlert>
      )}
      <WorkspaceTasks
        key={JSON.stringify([id, view?.version, preview])}
        teams={teams}
        search={{ layout, group }}
        preview={preview}
        view={view}
        timeZone={timeZone}
        display={display}
        projectLists={projectLists}
      />
    </>
  );
}

function WorkspaceViewMenu({ view }: { view: WorkspaceView | undefined }) {
  const listing = useQuery({
    queryKey: workspaceListKey,
    queryFn: ({ signal }) =>
      workspaceReads.requestAll(listWorkspaceViewsRoute, {
        query: { limit: 200 },
        signal,
      }),
    refetchInterval: 30_000,
  });
  const listed = listing.isSuccess ? listing.data : [];
  const views = view
    ? [...listed.filter(({ id }) => id !== view.id), view]
    : listed;
  const title = view?.name ?? "All teams";
  return (
    <Menu modal={false}>
      <MenuTrigger
        title={title}
        className="flex max-w-full min-w-0 items-center gap-1 rounded"
      >
        <span className="truncate">{title}</span>
        <Chevron className="shrink-0" />
      </MenuTrigger>
      <MenuContent align="start">
        <MenuItem asChild current={!view}>
          <Link
            {...allTeams}
            activeOptions={{ exact: true, includeSearch: false }}
          >
            All teams
          </Link>
        </MenuItem>
        {[true, false].map((shared) => {
          const group = views
            .filter((item) => item.shared === shared)
            .sort((a, b) => a.name.localeCompare(b.name));
          return (
            !!group.length && (
              <DropdownMenu.Group key={String(shared)}>
                <MenuLabel>{shared ? "Shared" : "Personal"}</MenuLabel>
                {group.map(({ id, name }) => (
                  <MenuItem key={id} asChild current={id === view?.id}>
                    <Link
                      to={viewsPath}
                      params={{ id }}
                      search={{}}
                      title={name}
                    >
                      <span className="truncate">{name}</span>
                    </Link>
                  </MenuItem>
                ))}
              </DropdownMenu.Group>
            )
          );
        })}
      </MenuContent>
    </Menu>
  );
}

function WorkspaceActions({
  view,
  write,
  owns,
  admin,
}: {
  view: WorkspaceView;
  write: ReturnType<typeof useWorkspaceWrite>;
  owns: boolean;
  admin: boolean;
}) {
  const navigate = useNavigate();
  const favorite = useFavorite("view", view.id);
  const [action, choose] = useState<
    "Rename" | "Share" | "Stop sharing" | "Delete view"
  >();
  const actions = [
    "Rename",
    ...(owns ? [view.shared ? "Stop sharing" : "Share"] : []),
    ...(owns || admin ? ["Delete view"] : []),
  ] as NonNullable<typeof action>[];
  return (
    <>
      <Menu modal={false}>
        <MenuTrigger
          aria-label="View options"
          className="rounded px-2 hover:bg-hover"
        >
          ⋯
        </MenuTrigger>
        <MenuContent align="end">
          {favorite.available && (
            <MenuItem
              disabled={favorite.isPending}
              onSelect={() => void favorite.toggle()}
            >
              {favorite.label}
            </MenuItem>
          )}
          {actions.map((name) => (
            <MenuItem
              key={name}
              disabled={write.isPending}
              onSelect={() => {
                write.reset();
                choose(name);
              }}
            >
              {name}
              {name === "Stop sharing" ? "" : "…"}
            </MenuItem>
          ))}
        </MenuContent>
      </Menu>
      {favorite.alert}
      <Dialog
        open={!!action}
        onOpenChange={() => !write.isPending && choose(undefined)}
      >
        {action && (
          <ViewForm
            title={action}
            action={action}
            saving={write.isPending}
            {...(action === "Rename"
              ? { name: view.name }
              : {
                  description:
                    action === "Share"
                      ? "Everyone in this workspace, including agents, can read the name and search text. Results depend on which teams you can see."
                      : action === "Delete view"
                        ? `Delete “${view.name}”? Its tasks stay.`
                        : "Only you will be able to open this view.",
                })}
            alert={write.error && problemMessage(write.error)}
            onSubmit={({ name }) =>
              write.mutate(
                {
                  version: view.version,
                  ...(action !== "Delete view" && {
                    body:
                      action === "Rename"
                        ? { name }
                        : { shared: action === "Share" },
                  }),
                },
                {
                  onSuccess: () => {
                    choose(undefined);
                    if (action === "Delete view") void navigate(allTeams);
                  },
                },
              )
            }
          />
        )}
      </Dialog>
    </>
  );
}

const unknownAnswer = (error: unknown) =>
  error instanceof ReloadNeeded ||
  error instanceof SyntaxError ||
  (isProblem(error) && error.status === 422);

const openTypes = statusTypeGroups
  .map(({ type }) => type)
  .filter((type) => !isClosed(type));

function useColumn(
  scope: string,
  read: {
    preview?: WorkspaceViewFilter | undefined;
    view?: WorkspaceView | undefined;
    timeZone: string;
    order: ReturnType<typeof displaySort>;
  },
  enabled: boolean,
  statusType?: StatusType | StatusType[],
) {
  const finished = typeof statusType === "string" && isClosed(statusType);
  const sort =
    read.order === "priority" && finished ? "-finishedAt" : read.order;
  return useInfiniteQuery({
    queryKey: ["tasks", "workspace-views", scope, statusType, sort],
    enabled,
    gcTime: 0,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam: cursor, signal }) => {
      const query = {
        statusType,
        limit: 50,
        cursor,
        sort,
      } as const;
      const { view, preview, timeZone } = read;
      const sent =
        preview && (view || preview.length)
          ? workspaceTaskReads.request(previewWorkspaceViewRoute, {
              body: {
                ...query,
                filter: preview,
                timeZone,
              },
              signal,
            })
          : (view ? workspaceTaskClient(view) : workspaceTaskReads).request(
              listTasksRoute,
              {
                query: { ...query, view: view?.id },
                signal,
              },
            );
      return sent.catch((error: unknown) => {
        if (
          cursor &&
          isProblem(error) &&
          (error.status === 400 || error.status === 429)
        )
          continuationErrors.add(error);
        throw error;
      });
    },
    retry: (failures, error) =>
      failures < 3 &&
      !unknownAnswer(error) &&
      !(isProblem(error) && error.status < 500),
    getNextPageParam: ({ nextCursor }) => nextCursor ?? undefined,
  });
}

function WorkspaceTasks({
  search,
  teams,
  display,
  projectLists,
  ...filtered
}: {
  search: WorkspaceSearch;
  teams: Project[];
  display: Display;
  projectLists: UseQueryResult<{ id: string; name: string }[]>[];
  preview?: WorkspaceViewFilter | undefined;
  view?: WorkspaceView | undefined;
  timeZone: string;
}) {
  const scope = useId();
  const read = { ...filtered, order: displaySort(display) };
  const group = search.group ?? "statusType";
  const split = group !== "statusType";
  const all = display.showCompletedTasks === "all";
  const columns = {
    triage: useColumn(scope, read, !split, "triage"),
    backlog: useColumn(scope, read, !split, "backlog"),
    unstarted: useColumn(scope, read, !split, "unstarted"),
    started: useColumn(scope, read, !split, "started"),
    completed: useColumn(scope, read, !split && all, "completed"),
    canceled: useColumn(scope, read, !split && all, "canceled"),
  };
  const types = (Object.keys(columns) as StatusType[]).filter(
    (type) => all || !isClosed(type),
  );
  const oneStream = useColumn(scope, read, split, all ? undefined : openTypes);
  const streams = split ? [oneStream] : types.map((type) => columns[type]);
  const people = useQuery(everyActorQuery);
  const names =
    group === "assignee" ? [people] : group === "project" ? projectLists : [];
  const { data: me } = useQuery(meQuery);
  const tasks = uniqueById(
    streams.flatMap(
      (stream) => stream.data?.pages.flatMap(({ data }) => data) ?? [],
    ),
  );
  const represented = teams.filter(({ id }) =>
    tasks.some(({ projectId }) => id === projectId),
  );
  const statuses = useQueries({
    queries: represented.map(({ key }) => workspaceStatusesQuery(scope)(key)),
  });
  const rows = taskRows(
    tasks.filter(({ projectId }) =>
      represented.some(({ id }) => id === projectId),
    ),
    statuses.flatMap(({ data }) => data ?? []),
    me?.id,
  ).filter(({ status }) => all || !status || !isClosed(status.type));
  const projectNames = new Map(
    projectLists.flatMap(({ data = [] }) =>
      data.map(({ id, name }) => [id, name] as const),
    ),
  );
  const unlisted =
    group === "project" && projectLists.every(({ data }) => data)
      ? [...new Set(rows.flatMap(({ task }) => task.outcomeId ?? []))]
          .filter((id) => !projectNames.has(id))
          .sort()
          .join()
      : "";
  const readNames = useEffectEvent(() => {
    for (const { refetch } of projectLists) void refetch();
  });
  useEffect(() => {
    if (unlisted) readNames();
  }, [unlisted]);
  const { announce } = useCommandHost();
  const undo = useContext(UndoNotice);
  const forget = useEffectEvent(() => undo?.forgetScope(scope));
  useLayoutEffect(() => () => forget(), []);
  const [added, setAdded] = useState<string>();
  useLayoutEffect(() => {
    const row = rows.find(({ task }) => task.id === added);
    const link =
      row && document.querySelector<HTMLElement>(`[data-row="${row.task.id}"]`);
    if (!row || !link) return;
    link.focus();
    announce(
      `${represented.find(({ id }) => id === row.task.projectId)?.name}, ${row.status?.name}. ${rows.filter(({ status }) => split || status?.type === row.status?.type).length} tasks loaded.`,
    );
    setAdded(undefined);
  });
  const more = (stream: typeof oneStream, label?: string) =>
    stream.hasNextPage && (
      <>
        <Button
          aria-disabled={stream.isFetchingNextPage}
          className="aria-disabled:opacity-50"
          onClick={async () => {
            if (stream.isFetchingNextPage) return;
            const before = stream.data?.pages ?? [];
            const result = await stream.fetchNextPage({ cancelRefetch: true });
            if (!result.isSuccess) return;
            setAdded(
              result.data.pages[before.length]?.data.find(
                ({ id, projectId }) =>
                  teams.some(({ id }) => id === projectId) &&
                  !before.some(({ data }) =>
                    data.some((task) => task.id === id),
                  ),
              )?.id,
            );
          }}
        >
          Load more{label && ` in ${label}`}
        </Button>
        {stream.isFetchNextPageError && (
          <FormAlert>Could not load more tasks.</FormAlert>
        )}
      </>
    );
  const [failure] = [...streams, ...statuses, ...names].filter(blocksRead);
  if (failure)
    return (
      <LoadError
        error={
          unknownAnswer(failure.error) ? new ReloadNeeded() : failure.error
        }
        onRetry={() => void failure.refetch()}
      />
    );
  if ([...streams, ...statuses, ...names].some(({ isPending }) => isPending))
    return <LoadingRows />;
  const View = search.layout === "list" ? TaskList : TaskBoard;
  const rank = (type: StatusType) =>
    Number(!!display.orderByRecentlyFinished && isClosed(type));
  const splitGroups = () => {
    if (group === "team")
      return represented
        .toSorted((a, b) => a.key.localeCompare(b.key))
        .map(({ id, key, name }) => ({
          key,
          heading: { kind: "text", label: `${key} · ${name}` } as const,
          rows: rows.filter(({ task }) => task.projectId === id),
        }));
    if (group === "project") return groupByProject(rows, projectNames);
    return groupRows(rows, group, {
      statuses: [],
      activityDate: localActivityDate,
      assignee: {
        me: me?.id,
        actors: people.data ?? [],
        serverDecides: true,
      },
    });
  };
  const groups = split
    ? splitGroups()
        .filter(
          ({ key, heading, rows }) =>
            rows.length > 0 ||
            (search.layout === "board" &&
              (heading?.kind === "priority" || key === "unassigned")),
        )
        .map((each) => ({
          ...each,
          count: oneStream.hasNextPage
            ? `Loaded ${each.rows.length}`
            : each.rows.length,
        }))
    : types
        .flatMap((key) => statusTypeGroups.filter(({ type }) => type === key))
        .toSorted((a, b) => rank(b.type) - rank(a.type))
        .map(({ type, label }) => {
          const stream = columns[type];
          const shown = rows.filter(({ status }) => status?.type === type);
          return {
            key: type,
            heading: { kind: "statusType", type, label } as const,
            rows: shown,
            count: stream.hasNextPage ? `${shown.length}+` : shown.length,
            footer: more(stream, label),
          };
        })
        .filter(({ key, rows }) => key !== "triage" || rows.length > 0);
  return (
    <>
      <View
        groups={groups}
        presentation={{
          fields: {
            ...displayViews.allTasks.builtIn,
            fieldLabels: false,
            fieldAssignee: false,
            fieldPriority: display.fieldPriority,
            fieldTimeInStatus: display.fieldTimeInStatus,
            orderByRecentlyFinished: display.orderByRecentlyFinished,
          },
          statusInHeading: true,
          holder: "name",
          workspace: { teams, scope },
        }}
      />
      {split && more(oneStream)}
      {!rows.length && <EmptyState title="No tasks match" />}
    </>
  );
}
