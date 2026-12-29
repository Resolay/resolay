import {
  type CreateView,
  deleteViewRoute,
  type Project,
  type ProjectId,
  type SavedView,
  type UpdateView,
  updateViewRoute,
  type ViewDisplay,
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
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { thisWeek } from "../activity.ts";
import {
  api,
  managesProject,
  meQuery,
  projectById,
  projectsQuery,
  projectTasksQuery,
  ReloadNeeded,
  statusesQuery,
  viewQuery,
  viewsQuery,
  viewTasksQuery,
} from "../api.ts";
import {
  type Display,
  showsHandoffLine,
  taskSort,
  viewDisplay,
  withOrdering,
} from "../display-options.ts";
import { calendarDay, shortDay } from "../due.ts";
import { useActorNames } from "../names.ts";
import { problemMessage } from "../problem-message.ts";
import {
  displayOf,
  filtersOfView,
  isChanged,
  isKnownDraft,
  sameDisplay,
  sameFilter,
  type ViewDraft,
  viewFilterOf,
  viewTextOf,
} from "../saved-view.ts";
import {
  usePageCommands,
  whenNothingHasFocus,
} from "../shell/command-host.tsx";
import { hasFilters, type TaskFilters } from "../task-filters.ts";
import { teamViews } from "../task-list.ts";
import { Button, buttonStyles } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { DisplayMenu, LayoutSwitch } from "../ui/display-menu.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { FormAlert } from "../ui/form-alert.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu.tsx";
import { goneText, SaveView, ViewForm } from "../ui/save-view.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import {
  focusFilterButton,
  TaskFilterChips,
  TaskFilterMenu,
  useFilterWords,
} from "../ui/task-filters.tsx";
import {
  type DisplayOptions,
  useListLayout,
} from "../ui/use-display-options.ts";
import { useOnline } from "../ui/use-online.ts";
import { useReturnFocus } from "../ui/use-return-focus.ts";
import { useToday } from "../ui/when.tsx";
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
  controls,
}: {
  project: Project;
  children: React.ReactNode;
  controls?: React.ReactNode;
}) {
  return (
    <div className="px-4 py-6">
      <ProjectTaskHeader project={project} controls={controls} />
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
          action={
            <Button data-reload onClick={() => location.reload()}>
              Reload
            </Button>
          }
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
              className={`${buttonStyles("secondary")} h-auto min-h-8 wrap-anywhere`}
            >
              Views of {project.name}
            </Link>
          }
        />
      )}
    </ViewsPage>
  );
}

const namesProject = ({ filter }: Pick<SavedView, "filter">) =>
  filter.some(({ field }) => field === "project");

function useViewWords({ key }: Project, withProjects?: boolean) {
  const { data: statuses } = useSuspenseQuery(statusesQuery(key));
  const { conditionsOf, goneIn } = useFilterWords(key, statuses, withProjects);
  const wordsOf = ({ viewType, filter }: SavedView) => {
    const filters = filtersOfView(filter);
    if (filters === null) return [new ReloadNeeded().message];
    const conditions = conditionsOf(filters);
    return viewType === "allTasks" && conditions.length > 0
      ? conditions
      : [teamViews[viewType].label, ...conditions];
  };
  return { wordsOf, goneIn, statuses };
}

function useLinkCopy({ key }: Project) {
  const [said, setSaid] = useState("");
  const copyLink = async (id: ViewId, search = "") => {
    const link = `${location.origin}/teams/${key}/views/${id}${search}`;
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

const focusSave = () =>
  document.querySelector<HTMLElement>("[data-save]")?.focus();

function useViewChange(id?: ViewId, published?: Map<number, number>) {
  const queryClient = useQueryClient();
  return useMutation({
    ...(id && { scope: { id } }),
    mutationFn: ({ view, body }: { view: SavedView; body?: UpdateView }) => {
      const params = { id: view.id };
      if (body?.personalDisplay)
        return api.request(updateViewRoute, { params, body });
      const versions = body?.filter && !body.display ? published : undefined;
      let version = view.version;
      while (versions?.has(version)) version = versions.get(version) ?? version;
      const headers = { "if-match": `"${version}"` };
      return body
        ? api.request(updateViewRoute, { params, headers, body })
        : api.request(deleteViewRoute, { params, headers });
    },
    onSuccess: async (view, { view: previous, body }) => {
      if (!view) return;
      if (body?.display && !body.filter && view.version > previous.version)
        published?.set(previous.version, view.version);
      const { queryKey } = viewQuery(view.id);
      await queryClient.cancelQueries({ queryKey, exact: true });
      queryClient.setQueryData(queryKey, view);
    },
    onError: () => queryClient.invalidateQueries({ queryKey: ["projects"] }),
    onSettled: (_, error, { body }) => {
      if (body?.personalDisplay && !error) return;
      return queryClient.invalidateQueries({
        predicate: ({ queryKey: [subject] }) =>
          subject === "views" || subject === "favorites",
      });
    },
  });
}

function ViewList({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  const { data: me } = useSuspenseQuery(meQuery);
  const { copyLink, said } = useLinkCopy(project);
  const [asked, setAsked] = useState<{ view: SavedView; renames: boolean }>();
  const change = useViewChange();
  const { error, isPending, variables } = change;
  const changed = change.isSuccess && variables?.view.id;
  useEffect(() => {
    if (changed) whenNothingHasFocus(() => focusView(changed));
  }, [changed]);
  const views = useQuery(viewsQuery(project.key));
  const { wordsOf } = useViewWords(project, views.data?.some(namesProject));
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
  const settle = (saved: SavedView | undefined, error: Error | null) => {
    const list = queryClient.getQueryData(viewsQuery(key).queryKey);
    const view = (error && list?.find(({ id }) => id === target?.id)) || saved;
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
    <ViewsPage
      project={project}
      controls={
        <Link
          to="/teams/$key"
          params={{ key }}
          search={{ newView: true }}
          className={buttonStyles("secondary")}
        >
          New view
        </Link>
      }
    >
      <output className="wrap-anywhere empty:absolute">{said}</output>
      {!target && alert && <FormAlert>{alert}</FormAlert>}
      {byName.length === 0 && (
        <EmptyState title="No views yet.">
          Choose New view to filter or change how the team's tasks are
          displayed.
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
            onSubmit={({ name }, nameChanged) => {
              const body = asked?.renames && { body: { name } };
              change.mutate(
                { view: target, ...body },
                {
                  onSettled: (saved, error) =>
                    settle(nameChanged() ? saved || target : undefined, error),
                },
              );
            }}
            onCloseAutoFocus={() => focusView(target.id)}
          />
        )}
      </Dialog>
    </ViewsPage>
  );
}

function OpenView({ project, id }: { project: Project; id: string }) {
  const { draft } = useSearch({ strict: false });
  const found = useQuery(viewQuery(id));
  const [local, setLocal] = useState<ViewDisplay>();
  const known = isKnownDraft(draft);
  const query = known ? found : { ...found, error: new ReloadNeeded() };
  return known && found.data?.teamId === project.id && !stops(found.error) ? (
    <ViewTasks
      project={project}
      view={found.data}
      draft={draft}
      local={local}
      setLocal={setLocal}
    />
  ) : (
    <NotShown project={project} query={query} />
  );
}

type At = {
  project: Project;
  view: SavedView;
  draft: ViewDraft | undefined;
  local: ViewDisplay | undefined;
  setLocal: (display?: ViewDisplay) => void;
};

function ViewTasks({ project, view, draft, local, setLocal }: At) {
  const navigate = useNavigate();
  const actorName = useActorNames();
  const { data: me } = useSuspenseQuery(meQuery);
  const { goneIn, wordsOf, statuses } = useViewWords(
    project,
    namesProject(view) || (!!draft && namesProject(draft)),
  );
  const { copyLink, said } = useLinkCopy(project);
  const [publishedVersions] = useState(() => new Map<number, number>());
  const save = useViewChange(view.id, publishedVersions);
  const personal = useViewChange(view.id, publishedVersions);
  const copyButton = useRef<HTMLButtonElement>(null);
  const confirmed = () => setLocal(undefined);
  function remember(changes?: Partial<Display>) {
    const next = changes ? { ...local, ...changes } : {};
    const body = { personalDisplay: next as ViewDisplay };
    setLocal(body.personalDisplay);
    personal.mutate({ view, body }, { onSuccess: confirmed });
  }
  const isSaved = (at: unknown) =>
    !save.isPending &&
    isKnownDraft(at) &&
    (!at?.display || !view.personalDisplay || !!save.data) &&
    [view, save.data ?? view].some((now) => at && !isChanged(now, at));
  const isLeft = isSaved(draft);
  const change = isLeft ? undefined : draft;
  const legacy = !!change?.display || !view.personalDisplay;
  const preferences =
    local && !Object.keys(local).length
      ? {}
      : { ...view.personalDisplay, ...local };
  const sent = isProblem(save.error, "precondition-failed") && save.variables;
  const asks = !!change && !!sent && sent.view.version !== view.version;
  const personalDisplay = { ...view.display, ...withOrdering(preferences) };
  const own = {
    ...view,
    filter: change?.filter ?? view.filter,
    display: change?.display ?? personalDisplay,
  };
  const shown = asks ? view : own;
  const display = displayOf(shown);
  const layout = useListLayout(view.id);
  const linked = change?.display;
  const hasLinkedLayout =
    linked?.layout !== undefined || linked?.showTimeline !== undefined;
  const presented = layout.display(display, hasLinkedLayout);
  const refiltered = !sameFilter(view, shown);
  const q = viewTextOf(shown);
  const canRead = useOnline() || !q;
  const today = useToday(view.timeZone);
  const [day, setDay] = useState(today);
  const saved = refiltered ? view : shown;
  const viewTasks = viewTasksQuery(saved, today);
  const ofView = useQuery({ ...viewTasks, enabled: canRead && !refiltered });
  const ofDay = useQuery({ ...viewTasksQuery(saved, day), enabled: false });
  if (ofView.data && day !== today) setDay(today);
  const list = projectTasksQuery(
    project.key,
    taskSort(display),
    showsHandoffLine(presented),
    q,
    view.viewType,
  );
  const ofTeam = useQuery({ ...list, enabled: canRead && refiltered });
  const [wanted, other] = refiltered
    ? [ofTeam, ofDay]
    : [ofView, day === today ? ofTeam : ofDay];
  const mayHold = wanted.isPending || (!refiltered && !wanted.data);
  const isHeld = mayHold && q === viewTextOf(view) && !!other.data?.length;
  const tasks = isHeld && !display.orderManually ? other : wanted;
  const copy = { id: "copy-view-link", label: "Copy view link" };
  const link = () => copyLink(view.id, change && location.search);
  usePageCommands("View", () => [{ ...copy, run: link, worksOffline: true }]);
  const settle = useEffectEvent((isLeft: boolean) => {
    if (!isLeft) return;
    const search = (at: { draft?: unknown }) => (isSaved(at.draft) ? {} : at);
    void navigate({ to: ".", search, replace: true, resetScroll: false });
    save.reset();
  });
  useEffect(() => settle(isLeft), [isLeft]);
  const hasChange = !!change;
  useEffect(() => (hasChange ? whenNothingHasFocus : undefined), [hasChange]);
  const filters = filtersOfView(shown.filter);
  const ownFilters = filtersOfView(own.filter);
  if (filters === null || ownFilters === null) throw new ReloadNeeded();
  if (stops(wanted.error) || isProblem(wanted.error, "not-found"))
    return <NotShown project={project} query={wanted} />;
  const show = (search: { draft?: ViewDraft }) =>
    void navigate({ to: ".", search, resetScroll: false });
  const asDisplay = (d: Display) =>
    viewDisplay(view.viewType, d) as CreateView["display"];
  const edit = (filters: TaskFilters, display: Display) => {
    const next = {
      version: (change ?? view).version,
      filter: viewFilterOf(filters),
      ...(legacy && { display: asDisplay(display) }),
    };
    if (!save.isPending) save.reset();
    const linked = change?.display && view.personalDisplay;
    const keep = save.isPending || linked || isChanged(view, next);
    show(keep ? { draft: next } : {});
  };
  const onChange = (next: TaskFilters) => edit(next, display);
  const options: DisplayOptions = {
    view: { viewType: view.viewType, project: project.key },
    display: presented,
    saved: legacy || !personal.isError,
    change(changes) {
      if (!hasLinkedLayout && layout.choose(changes)) return;
      if (legacy) edit(filters, { ...display, ...changes });
      else remember(changes);
    },
    ...(!legacy && {
      hasPersonal: !sameDisplay(
        displayOf(view),
        displayOf({ ...view, display: personalDisplay }),
      ),
      resetToDefault: () => remember(),
    }),
  };
  const send = ({ version, ...body }: ViewDraft) =>
    save.mutate({ view: { ...view, version }, body });
  const gone = change && !sameFilter(view, change) ? goneIn(ownFilters) : [];
  const isGone = gone.length > 0;
  const stopped = isGone || save.isPending;
  const failed = asks ? null : save.error;
  const alert = isGone ? goneText(gone) : failed && problemMessage(failed);
  const joined = project.myRole !== null || me.workspaceRole === "owner";
  function published(saved: typeof personal.data) {
    confirmed();
    if (!saved || !change) return;
    const search = (at: { draft?: unknown }) =>
      isKnownDraft(at.draft) && at.draft?.version === view.version
        ? { draft: { ...at.draft, version: saved.version } }
        : at;
    void navigate({ to: ".", search, replace: true, resetScroll: false });
  }
  if (joined && view.shared && options.hasPersonal && !save.isPending)
    options.saveForEveryone = () => {
      const body = { display: asDisplay(display) };
      personal.mutate({ view, body }, { onSuccess: published });
    };
  if (options.hasPersonal || change)
    options.saveAsNew = () => copyButton.current?.click();
  const small = "h-7 px-2 text-xs aria-disabled:opacity-50";
  const saveAsNew = (
    <SaveView
      project={project}
      viewType={view.viewType}
      filters={ownFilters}
      display={displayOf(own)}
      label="Save as new view"
      ref={copyButton}
    />
  );
  const bar = change && (
    <>
      Changed, not saved
      {(joined || !view.shared) && (
        <Button
          data-save
          className={small}
          aria-disabled={stopped}
          onClick={() => stopped || send(change)}
        >
          {save.isPending ? "Saving…" : "Save"}
        </Button>
      )}
      {!asks && saveAsNew}
      <Button variant="ghost" className={small} onClick={() => show({})}>
        Reset
      </Button>
    </>
  );
  const isAll = view.viewType === "allTasks" && hasFilters(filters);
  const start = isAll ? "" : teamViews[view.viewType].label;
  const props = { projectKey: project.key, filters, statuses, onChange };
  const found = tasks.data ?? [];
  const replace = () => change && send({ ...change, version: view.version });
  return (
    <TeamTasks
      project={project}
      viewType={view.viewType}
      savedView={view}
      tasks={tasks}
      filters={filters}
      shownFilters={(tasks !== wanted && filtersOfView(view.filter)) || filters}
      today={tasks === ofDay ? day : today}
      display={presented}
      timeZone={view.timeZone}
      onLayout={options.change}
      noMatch={<EmptyState title="No tasks in this view" />}
      controls={(shown) => (
        <>
          <LayoutSwitch options={options} />
          <TaskFilterMenu {...props} statuses={shown} tasks={found} saved />
          <DisplayMenu options={options} />
          {!change && (
            <span className="flex items-center gap-2 text-sm [&>a]:underline">
              <Link to="/activity" search={{ ...thisWeek, view: view.id }}>
                This week
              </Link>
              <Link to="/agents" search={{ view: view.id }}>
                Agents
              </Link>
            </span>
          )}
          {view.shared && options.hasPersonal && (
            <fieldset
              className="flex flex-wrap items-center gap-1.5 text-xs"
              aria-label="Your display"
            >
              <span>Your display</span>
              <Button
                variant="ghost"
                className={small}
                aria-label="Reset your display"
                onClick={() => {
                  options.resetToDefault?.();
                  focusFilterButton();
                }}
              >
                Reset
              </Button>
              {options.saveForEveryone && (
                <Button
                  variant="ghost"
                  className={small}
                  onClick={() => {
                    options.saveForEveryone?.();
                    focusFilterButton();
                  }}
                >
                  Save for everyone
                </Button>
              )}
            </fieldset>
          )}
          {!change && options.hasPersonal && <div hidden>{saveAsNew}</div>}
        </>
      )}
      conditions={(_, count) => (
        <TaskFilterChips {...props} count={count} start={start}>
          {!refiltered && view.missing.length > 0 && (
            <span>Part of this filter no longer exists.</span>
          )}
          <output className="wrap-anywhere empty:absolute">{said}</output>
          <div className="grid basis-full gap-2">
            <div role="status" className="flex flex-wrap items-center gap-1.5">
              {bar}
              {isHeld && wanted.isPending && "Updating"}
            </div>
            {change && alert && <FormAlert>{alert}</FormAlert>}
            {isHeld && wanted.error && (
              <FormAlert>
                {`The latest tasks could not load. ${problemMessage(wanted.error)} `}
                <Button className={small} onClick={() => void wanted.refetch()}>
                  Try again
                </Button>
              </FormAlert>
            )}
          </div>
          <Dialog open={asks} onOpenChange={() => save.reset()}>
            <ViewForm
              key={view.version}
              description={`Present view: ${wordsOf(view).join(", ")}`}
              title={`${actorName(view.updatedById)} changed this view. Replace it with your version?`}
              action="Replace"
              alert={null}
              saving={false}
              onSubmit={replace}
              onCloseAutoFocus={focusSave}
            >
              {saveAsNew}
            </ViewForm>
          </Dialog>
        </TaskFilterChips>
      )}
    />
  );
}
