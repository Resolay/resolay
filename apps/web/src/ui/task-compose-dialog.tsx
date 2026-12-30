import {
  type ActorId,
  type CreateTask,
  createTaskRoute,
  type OutcomeId,
  type Project,
  type ProjectId,
  type ProjectMember,
  type Status,
  type StatusId,
  type TaskTemplate,
} from "@resolay/schema";
import { idempotencyKey } from "@resolay/sdk";
import {
  type QueryClient,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  type ComponentProps,
  type FormEvent,
  type ReactNode,
  Suspense,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import {
  actorsQuery,
  api,
  captureSession,
  discardRefusedOutcome,
  invalidateOutcomeProgress,
  labelsQuery,
  membersQuery,
  meQuery,
  networkFailures,
  offlineMessage,
  outcomesQuery,
  projectById,
  projectsQuery,
  statusesQuery,
  templatesQuery,
} from "../api.ts";
import {
  type ComposeContext,
  type ComposeDraft,
  type ComposeField,
  type ComposeProblems,
  type ComposeTitle,
  createBody,
  defaultStatusOf,
  eligibleOutcomeId,
  emptyDraft,
  firstProblem,
  forgetComposeDraft,
  inProject,
  keepComposeDraft,
  keptComposeDraft,
  maxTitleLength,
  memberStatusId,
  missingFields,
  parsePastedTitles,
  refusedFields,
  stripTitleRetries,
} from "../compose-draft.ts";
import { composing } from "../shell-keys.ts";
import { delegateCandidates, useTeamActors } from "../team-actors.ts";
import { ActorChoices, DelegateOptions } from "./actor-picker.tsx";
import { Button } from "./button.tsx";
import { Dialog, DialogClose, DialogContent } from "./dialog.tsx";
import { MarkdownField, SelectField } from "./fields.tsx";
import { DraftWarning, ErrorAlert } from "./form-alert.tsx";
import { LabelChoices, toggledLabel } from "./label-choices.tsx";
import { useMentionSource } from "./markdown.tsx";
import {
  focusMenuStart,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "./menu.tsx";
import { PriorityChoices, PriorityIcon, priorityOf } from "./priority.tsx";
import { StatusChoices, StatusDot } from "./status-dot.tsx";
import { useOnline } from "./use-online.ts";

const oneLine = (text: string) => text.replace(/\s*[\r\n]+\s*/g, " ");

function activeMemberIds(members: readonly ProjectMember[]): Set<ActorId> {
  return new Set(
    members
      .filter(({ actor }) => actor.deactivatedAt === null)
      .map(({ actor }) => actor.id),
  );
}

function lastTeam(userId: ActorId, used?: ProjectId): string | null {
  const key = `resolay.last-team.${userId}`;
  try {
    if (used) localStorage.setItem(key, used);
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function openingDraft(
  queryClient: QueryClient,
  userId: ActorId,
  projects: readonly Project[],
  context: ComposeContext | null,
): ComposeDraft {
  const kept = keptComposeDraft(userId);
  if (context?.chooseTeam) return inProject(kept, null);
  const isKept = kept !== emptyDraft;
  const last = isKept ? kept.projectId : lastTeam(userId);
  const wanted = isKept ? last : (context?.projectId ?? last);
  const preferred =
    projects.find(({ id }) => id === wanted) ??
    projects.find((a) => !isKept && a.myRole && a.visibility === "public") ??
    projects.find((a) => !isKept && a.myRole);
  const outcome = isKept ? undefined : context?.outcome;
  const participating = outcome
    ? projects.filter(
        ({ id, myRole }) =>
          myRole && outcome.teams.some((team) => team.id === id),
      )
    : [];
  const joined =
    participating.find(({ id }) => id === preferred?.id) ?? participating[0];
  const project = joined ?? preferred;
  if (project === undefined) return inProject(kept, null);
  const members =
    queryClient.getQueryData(membersQuery(project.key).queryKey) ?? [];
  const draft = inProject(
    kept,
    project.id,
    project.visibility === "private" ? activeMemberIds(members) : undefined,
  );
  const start = { ...context?.start, ...context?.column };
  return isKept
    ? draft
    : { ...draft, start, outcomeId: (joined && outcome?.id) ?? null };
}

export function useTemplates(open: boolean, context: ComposeContext | null) {
  const client = useQueryClient();
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: teams } = useSuspenseQuery(projectsQuery);
  const id =
    useOnline() &&
    open &&
    openingDraft(client, me.id, teams, context).projectId;
  const [list] = useQueries({
    queries: teams.filter((t) => t.id === id).map((t) => templatesQuery(t.key)),
  });
  return list?.isSuccess && list.data.length;
}

const unavailableAssignee = "Choose another assignee or Unassigned.";

type Edit = (patch: Partial<ComposeDraft>) => void;

export function TaskComposeDialog({
  context,
  fromTemplate,
  onCreated,
  onDiscard,
  onCloseAutoFocus,
}: {
  context: ComposeContext | null;
  fromTemplate: boolean;
  onCreated: (
    identifier: string,
    batch?: { last: string; count: number },
  ) => void;
  onDiscard: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const queryClient = useQueryClient();
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: projects, refetch: refreshTeams } =
    useSuspenseQuery(projectsQuery);
  const [session] = useState(() => captureSession(queryClient));
  const [ownDraft, setDraft] = useState(() =>
    openingDraft(queryClient, me.id, projects, context),
  );
  const hidden = context?.hidden;
  const openingOutcome = context?.outcome;
  if (context?.projectId !== ownDraft.projectId) context = null;
  const [column, setColumn] = useState(context?.column);
  const [problems, setProblems] = useState<ComposeProblems>({});
  const formRef = useRef<HTMLFormElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const [draftSaved, setDraftSaved] = useState(true);
  const [edited, setEdited] = useState(
    () => keptComposeDraft(me.id) !== emptyDraft,
  );
  const [partDate, setPartDate] = useState(false);
  const [queued, setQueued] = useState<SubmitEvent | null>(null);
  const [created, setCreated] = useState("");
  const [carriedAssignee, setCarriedAssignee] = useState<ActorId | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [pasted, setPasted] = useState<string[] | null>(null);
  const [progress, setProgress] = useState("");
  const justPasted = useRef(false);
  const cancelled = useRef(false);
  const pendingFocus = useRef<number | "title" | null>(null);
  const retry = useRef(ownDraft.retry ?? null);
  const projectFieldId = useId();
  const loadingMessageId = useId();
  const project =
    ownDraft.projectId === null
      ? null
      : (projectById(projects, ownDraft.projectId) ?? null);
  const sessionIsCurrent = session?.isCurrent() === true;
  const selectedTeams = project && sessionIsCurrent ? [project] : [];
  const [members] = useQueries({
    queries: selectedTeams.map(({ key }) => ({
      ...membersQuery(key),
      staleTime: 0,
    })),
  });
  const [statuses] = useQueries({
    queries: selectedTeams.map(({ key }) => statusesQuery(key)),
  });
  const [teamLabels] = useQueries({
    queries: selectedTeams.map(({ key }) => labelsQuery(key)),
  });
  const online = useOnline();
  const [templates] = useQueries({
    queries: online ? selectedTeams.map(({ key }) => templatesQuery(key)) : [],
  });
  const [revision, setRevision] = useState(0);
  const [menuOpen, setMenuOpen] = useState(fromTemplate);
  const [replacement, setReplacement] = useState<TaskTemplate>();
  const lastTemplate = useRef<TaskTemplate | null>(null);
  const moveToTitle = useRef(false);
  const titleInput = useRef<HTMLTextAreaElement>(null);
  const templateButton = useRef<HTMLButtonElement>(null);
  const actors = useQuery(actorsQuery);
  const assigneeGroups = useTeamActors(project, members?.data ?? []);
  const { holderId, ...start } = ownDraft.start ?? {};
  const holder =
    holderId === me.id
      ? me
      : (assigneeGroups.members.find(({ id }) => id === holderId) ??
        assigneeGroups.others.find(({ id }) => id === holderId));
  const missingHolder =
    !!holderId && !holder && !ownDraft.chosen?.includes("assigneeId");
  const needsHolder =
    missingHolder &&
    project?.visibility === "public" &&
    members?.isSuccess === true;
  if (holder?.kind === "agent") {
    start.assigneeId ??= me.id;
    start.delegateId = holder.id;
  } else if (holder) start.assigneeId = holder.id;
  const given = Object.entries({ ...start, ...column });
  const unchosen = given.filter(([field]) => !ownDraft.chosen?.includes(field));
  const draft = { ...ownDraft, ...Object.fromEntries(unchosen) };
  const labels = teamLabels?.data ?? [];
  const chosenLabels = labels.filter(({ id }) => draft.labelIds.includes(id));
  const statusId =
    statuses?.data?.find(({ id }) => id === draft.statusId)?.id ?? null;
  const isMember = project !== null && project.myRole !== null;
  const fallback = defaultStatusOf(statuses?.data ?? [], isMember);
  const chosenAssigneeId = draft.assigneeId;
  const assignedToMe = chosenAssigneeId === me.id;
  const carriesAssignee =
    assignedToMe ||
    (carriedAssignee !== null && carriedAssignee === chosenAssigneeId);
  const outsideMembers = (id: ActorId | null) =>
    id !== null &&
    project?.visibility === "public" &&
    members?.isSuccess === true &&
    !assigneeGroups.members.some((member) => member.id === id);
  const checksDirectory =
    needsHolder ||
    outsideMembers(chosenAssigneeId) ||
    outsideMembers(draft.delegateId);
  const checkingActors =
    refreshing || (checksDirectory && (actors.isPending || actors.isFetching));
  const actorsFailed = checksDirectory && actors.isError;
  const checkingAssignee =
    (chosenAssigneeId !== null || !!draft.delegateId) &&
    (members?.isPending || members?.isFetching || checkingActors);
  const checkingName = assignedToMe && checkingAssignee ? me.displayName : null;
  const assigneeId =
    members?.isSuccess &&
    [...assigneeGroups.members, ...assigneeGroups.others].some(
      ({ id }) => id === chosenAssigneeId,
    )
      ? chosenAssigneeId
      : null;
  if (teamLabels?.data) draft.labelIds = chosenLabels.map((label) => label.id);
  const candidates = delegateCandidates(assigneeGroups, assigneeId ?? me.id);
  const delegateId = [...candidates.members, ...candidates.others].some(
    ({ id }) => id === draft.delegateId,
  )
    ? draft.delegateId
    : null;
  const resolved = { ...draft, assigneeId, statusId, delegateId };
  const outcomes = useQuery({
    ...outcomesQuery(me.id, project?.key),
    enabled: project !== null && sessionIsCurrent,
    retry: false,
  });
  const checkingOutcomes =
    project !== null && (outcomes.isPending || outcomes.isFetching);
  const eligibleOutcomes =
    sessionIsCurrent &&
    project !== null &&
    !checkingOutcomes &&
    outcomes.isSuccess
      ? outcomes.data
      : undefined;
  const openingChoice =
    openingOutcome?.id === draft.outcomeId &&
    openingOutcome.teams.some(({ id }) => id === project?.id)
      ? [openingOutcome]
      : undefined;
  const shownOutcomes =
    eligibleOutcomes ??
    (sessionIsCurrent &&
    project &&
    (!outcomes.isError || networkFailures.has(outcomes.error))
      ? (outcomes.data ?? openingChoice)
      : undefined);

  useEffect(() => {
    if (edited && session?.isCurrent())
      setDraftSaved(keepComposeDraft(session.userId, ownDraft));
  }, [edited, ownDraft, session]);

  useLayoutEffect(() => {
    if (draft.projectId && !project && sessionIsCurrent) {
      setDraft((current) => inProject(current, null));
      setProblems({ projectId: "Choose a team again." });
    }
    if (
      !members?.isSuccess ||
      checkingAssignee ||
      actorsFailed ||
      draft.assigneeId === assigneeId
    )
      return;
    if (carriesAssignee)
      setProblems((current) => ({
        ...current,
        assigneeId: unavailableAssignee,
      }));
    setDraft((current) =>
      current.projectId === draft.projectId &&
      current.assigneeId === draft.assigneeId
        ? { ...current, assigneeId }
        : current,
    );
  }, [
    project,
    sessionIsCurrent,
    carriesAssignee,
    members?.isSuccess,
    checkingAssignee,
    actorsFailed,
    draft.projectId,
    draft.assigneeId,
    assigneeId,
  ]);

  useEffect(() => {
    if (eligibleOutcomes === undefined) return;
    setDraft((current) => {
      if (current.projectId !== project?.id) return current;
      const outcomeId = eligibleOutcomeId(current, eligibleOutcomes);
      return current.outcomeId === outcomeId
        ? current
        : { ...current, outcomeId };
    });
  }, [eligibleOutcomes, project?.id]);

  useEffect(() => {
    cancelled.current = false;
    return () => {
      cancelled.current = true;
    };
  }, []);

  useLayoutEffect(() => {
    const target = pendingFocus.current;
    if (target === null) return;
    pendingFocus.current = null;
    const el =
      target === "title"
        ? titleInput.current
        : formRef.current?.querySelectorAll<HTMLInputElement>(
            '[data-field="title"] input',
          )[target];
    el?.focus();
    if (target === "title" && el)
      el.setSelectionRange(el.value.length, el.value.length);
  });

  function focusField(field: ComposeField) {
    const root = formRef.current?.closest('[role="dialog"]');
    const bad = draft.titles?.findIndex(
      (x) => !x.title.trim() || x.title.trim().length > maxTitleLength,
    );
    const el =
      (field === "title" &&
        bad !== undefined &&
        root?.querySelectorAll<HTMLInputElement>('[data-field="title"] input')[
          Math.max(0, bad)
        ]) ||
      root?.querySelector<HTMLElement>(
        `[data-field="${field}"] :is(input, textarea, select, [role="textbox"], [aria-haspopup="menu"])`,
      );
    el?.focus();
  }

  function showProblems(found: ComposeProblems) {
    setProblems(found);
    const first = firstProblem(found);
    if (first !== null) focusField(first);
  }

  function clearProblems(fields: readonly string[]) {
    setProblems((current) =>
      fields.some((field) => field in current)
        ? Object.fromEntries(
            Object.entries(current).filter(
              ([field]) => !fields.includes(field),
            ),
          )
        : current,
    );
  }

  const edit: Edit = (patch) => {
    if (create.isPending) return;
    setQueued(null);
    retry.current = null;
    if ("title" in patch && !justPasted.current) setPasted(null);
    setEdited(true);
    if (patch.delegateId && !assigneeId) patch.assigneeId = me.id;
    if (patch.assigneeId === (draft.delegateId ?? holderId ?? null))
      patch.delegateId = null;
    setDraft(({ chosen = [], retry: _, ...current }) => {
      const fields = new Set([...chosen, ...Object.keys(patch)]);
      const titles =
        "titles" in patch ? patch.titles : stripTitleRetries(current.titles);
      return { ...current, ...patch, titles, chosen: [...fields] };
    });
    clearProblems(Object.keys(patch));
  };

  function updateTitles(
    next: ComposeTitle[] | undefined,
    focus: number | "title" | null = null,
    joinedTitle?: string,
  ) {
    if (create.isPending) return;
    setQueued(null);
    setPasted(null);
    setEdited(true);
    setDraft((current) => ({
      ...current,
      ...(joinedTitle === undefined ? {} : { title: joinedTitle }),
      titles: next,
      retry: undefined,
    }));
    clearProblems(["title"]);
    if (focus !== null) pendingFocus.current = focus;
  }

  function applyTemplate(item: TaskTemplate) {
    const { title, description } = item;
    setPasted(null);
    edit({ title, description, titles: undefined });
    lastTemplate.current = item;
    moveToTitle.current = true;
    setRevision((v) => v + 1);
    setReplacement(undefined);
  }
  function restoreFocus(event: Event) {
    event.preventDefault();
    const input = titleInput.current;
    if (moveToTitle.current && input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      moveToTitle.current = false;
    } else templateButton.current?.focus();
  }

  function chooseProject(projectId: ProjectId | null) {
    if (create.isPending) return;
    setQueued(null);
    retry.current = null;
    setEdited(true);
    setColumn(undefined);
    setCarriedAssignee(null);
    setDraft((current) => inProject(current, projectId));
    clearProblems(["projectId", "statusId", "assigneeId", "outcomeId"]);
    clearProblems(["labelIds"]);
  }

  const create = useMutation({
    mutationFn: async ({
      body,
      items,
    }: {
      body: CreateTask;
      chosenStatusId: StatusId | null;
      more: boolean;
      items?: readonly ComposeTitle[];
    }) => {
      if (!session?.isCurrent())
        throw new Error("Reopen New task to continue.");
      if (!items) {
        const payload = JSON.stringify(body);
        if (retry.current?.body !== payload)
          retry.current = { body: payload, key: idempotencyKey() };
        setDraftSaved(
          keepComposeDraft(session.userId, {
            ...ownDraft,
            retry: retry.current,
          }),
        );
        return {
          task: (
            await api.request(createTaskRoute, {
              body,
              headers: { "idempotency-key": retry.current.key },
            })
          ).task,
        };
      }
      let remaining = [...items];
      let working = ownDraft;
      let first = "";
      let last = "";
      let done = 0;
      const save = (titles: ComposeTitle[]) => {
        working = { ...working, titles };
        const saved = keepComposeDraft(session.userId, working);
        if (!cancelled.current) {
          setDraft(working);
          setDraftSaved(saved);
        }
      };
      try {
        for (const current of items) {
          if (!session.isCurrent())
            throw new Error("Reopen New task to continue.");
          if (!cancelled.current)
            setProgress(`Creating task ${done + 1} of ${items.length}…`);
          const itemBody: CreateTask = { ...body, title: current.title };
          const payload = JSON.stringify(itemBody);
          const itemRetry =
            current.retry?.body === payload
              ? current.retry
              : { body: payload, key: idempotencyKey() };
          remaining = [{ ...current, retry: itemRetry }, ...remaining.slice(1)];
          save(remaining);
          const { task } = await api.request(createTaskRoute, {
            body: itemBody,
            headers: { "idempotency-key": itemRetry.key },
          });
          first ||= task.identifier;
          last = task.identifier;
          done += 1;
          remaining = remaining.slice(1);
          if (session.isCurrent()) {
            lastTeam(session.userId, task.projectId);
            invalidateOutcomeProgress(queryClient, session, task.outcomeId);
            if (remaining.length) save(remaining);
          }
          if (remaining.length && cancelled.current) {
            void queryClient.invalidateQueries({ queryKey: ["tasks"] });
            return { cancelled: true as const };
          }
        }
      } catch (error) {
        if (done) void queryClient.invalidateQueries({ queryKey: ["tasks"] });
        throw error;
      } finally {
        if (!cancelled.current) setProgress("");
      }
      return { batch: { first, last, count: done } };
    },
    onSuccess: async (result, { chosenStatusId, more }) => {
      if ("cancelled" in result || !session?.isCurrent()) return;
      if ("batch" in result) {
        await queryClient.invalidateQueries({ queryKey: ["tasks"] });
        if (!session.isCurrent()) return;
        forgetComposeDraft();
        if (!cancelled.current) {
          const { first, last, count } = result.batch;
          onCreated(first, count > 1 ? { last, count } : undefined);
        }
        return;
      }
      const { task } = result;
      lastTeam(session.userId, task.projectId);
      invalidateOutcomeProgress(queryClient, session, task.outcomeId);
      const tasks = queryClient.invalidateQueries({ queryKey: ["tasks"] });
      const refresh = more
        ? Promise.all([
            tasks,
            refreshTeams(),
            (task.assigneeId || task.delegateId) && members?.refetch(),
            task.assigneeId && actors.refetch(),
          ])
        : tasks;
      if (!more) await refresh;
      if (!session.isCurrent()) return;
      retry.current = null;
      forgetComposeDraft();
      if (!more) return onCreated(task.identifier);
      setEdited(false);
      setDraftSaved(true);
      lastTemplate.current = null;
      setColumn(undefined);
      const {
        assigneeId: _,
        holderId: _holder,
        statusId: _status,
        priority: _priority,
        ...start
      } = context?.start ?? {};
      const { projectId, assigneeId, priority } = task;
      const statusId = chosenStatusId;
      start.delegateId = task.delegateId;
      setDraft({
        ...emptyDraft,
        projectId,
        assigneeId,
        statusId,
        priority,
        outcomeId: task.outcomeId,
        start,
      });
      setCreated(task.identifier);
      setCarriedAssignee(task.assigneeId);
      focusField("title");
      setRefreshing(true);
      void refresh.finally(() => setRefreshing(false));
    },
    onError: async (error, { body }) => {
      const refused = await discardRefusedOutcome(
        queryClient,
        session,
        projectById(projects, body.projectId)?.key,
        body.outcomeId,
        error,
      );
      if (!session?.isCurrent() || cancelled.current) return;
      if (refused) {
        setDraft((current) =>
          current.projectId === body.projectId &&
          current.outcomeId === body.outcomeId
            ? { ...current, outcomeId: null }
            : current,
        );
      }
      showProblems(refusedFields(error));
    },
  });
  const unplacedError =
    create.error !== null && firstProblem(refusedFields(create.error)) === null
      ? create.error.message === offlineMessage
        ? new Error(
            "You're offline. Your task may not have been created. Your draft is kept in New task, and sending it again does not create it twice.",
          )
        : create.error
      : null;
  const submissionPending =
    create.isPending ||
    checkingOutcomes ||
    (draft.outcomeId !== null && eligibleOutcomes === undefined) ||
    checkingActors ||
    checkingAssignee ||
    actorsFailed ||
    teamLabels?.isPending ||
    (project !== null && (!statuses?.isSuccess || !members?.isSuccess));
  const loadingTeamOptions =
    submissionPending &&
    !create.isPending &&
    (checkingOutcomes ||
      checkingActors ||
      teamLabels?.isPending ||
      members?.isFetching ||
      statuses?.isPending ||
      statuses?.isFetching);

  const lookupFailed =
    actorsFailed ||
    (!loadingTeamOptions &&
      (!project || (carriesAssignee && chosenAssigneeId !== assigneeId))) ||
    [members, statuses, outcomes, teamLabels].some((query) => query?.isError);
  useLayoutEffect(() => {
    if (!queued || (loadingTeamOptions && !lookupFailed)) return;
    setQueued(null);
    if (lookupFailed) return;
    if (missingHolder)
      setProblems({
        assigneeId:
          "The requested holder is unavailable. Review the assignment.",
      });
    else formRef.current?.requestSubmit(queued.submitter ?? undefined);
  }, [queued, loadingTeamOptions, lookupFailed, missingHolder]);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const sent = event.nativeEvent as SubmitEvent;
    if (create.isPending || !session?.isCurrent()) return;
    if (refreshing) return setQueued(sent);
    const missing = missingFields({
      ...resolved,
      projectId: project?.id ?? null,
    });
    if (problems.assigneeId === unavailableAssignee)
      missing.assigneeId = unavailableAssignee;
    if (project === null || firstProblem(missing) !== null) {
      showProblems(missing);
      return;
    }
    const date =
      formRef.current?.querySelector<HTMLInputElement>("[type=date]");
    setPartDate(date?.validity.badInput === true);
    if (date?.validity.badInput) return date.focus();
    if (submissionPending)
      return setQueued(loadingTeamOptions && !lookupFailed ? sent : null);
    setProblems({});
    create.mutate({
      more: !draft.titles && sent.submitter === moreButton.current,
      chosenStatusId: resolved.statusId,
      body: createBody(
        { ...resolved, projectId: project.id },
        eligibleOutcomes ?? [],
        memberStatusId(statuses?.data ?? [], isMember),
      ),
      ...(draft.titles ? { items: draft.titles } : {}),
    });
  }

  const inList = draft.titles !== undefined;
  const taskCount = draft.titles?.length ?? 0;
  const submitLabel = inList
    ? `Create ${taskCount} ${taskCount === 1 ? "task" : "tasks"}`
    : "Create task";
  const statusText =
    progress ||
    (created ? `Created ${created}. Enter the next task title.` : "");

  return (
    <DialogContent
      title="New task"
      placement="compose"
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        if (fromTemplate) return;
        focusField("title");
        const end = draft.title.length;
        titleInput.current?.setSelectionRange(end, end);
      }}
      onCloseAutoFocus={onCloseAutoFocus}
      onKeyDownCapture={(event) => {
        if (replacement) return;
        if (event.key === "Escape") setQueued(null);
        const ownKeys = '[data-link-popover], [role="menu"]';
        if (event.key !== "Enter" || composing(event.nativeEvent)) return;
        if (event.ctrlKey === event.metaKey || event.altKey) return;
        if (queued || event.repeat || event.defaultPrevented) return;
        if ((event.target as Element).closest(ownKeys)) return;
        if (create.isPending) return;
        event.preventDefault();
        event.stopPropagation();
        const button = event.shiftKey ? moreButton.current : null;
        formRef.current?.requestSubmit(button ?? undefined);
      }}
      onEscapeKeyDown={(event) => {
        if (create.isPending && !inList) event.preventDefault();
      }}
      onInteractOutside={(event) => {
        if (create.isPending && !inList) event.preventDefault();
      }}
      titleStart={
        <span
          data-field="projectId"
          className="flex max-w-full min-w-0 items-center"
        >
          <label htmlFor={projectFieldId} className="sr-only">
            Team
          </label>
          <select
            id={projectFieldId}
            value={draft.projectId ?? ""}
            aria-invalid={problems.projectId === undefined ? undefined : true}
            aria-describedby={
              problems.projectId === undefined
                ? undefined
                : `${projectFieldId}-message`
            }
            onChange={(event) =>
              chooseProject(
                event.target.value === ""
                  ? null
                  : (event.target.value as ProjectId),
              )
            }
            className="h-7 max-w-56 min-w-0 truncate rounded-md border border-field-boundary bg-surface px-2 text-[13px] font-medium text-ink aria-invalid:border-danger"
          >
            <option value="">Choose a team</option>
            {projects.map((each) => (
              <option key={each.id} value={each.id}>
                {each.name}
              </option>
            ))}
          </select>
          <span aria-hidden className="ml-2 shrink-0 text-ink-faint">
            ›
          </span>
        </span>
      }
    >
      {problems.projectId === undefined ? null : (
        <p
          id={`${projectFieldId}-message`}
          className="-mt-1 text-xs text-danger"
        >
          {problems.projectId}
        </p>
      )}
      <form
        ref={formRef}
        noValidate
        onSubmit={submit}
        className="-mx-4 flex min-h-0 flex-col gap-2"
      >
        <div className="grid min-h-0 grid-cols-[minmax(0,1fr)] scroll-py-2 gap-3 px-4 pb-1 not-in-data-low:overflow-y-auto [scrollbar-gutter:stable]">
          <div data-field="title" className="grid gap-1.5">
            {draft.titles ? (
              <TitleList
                titles={draft.titles}
                pending={create.isPending}
                errId={problems.title ? `${projectFieldId}-err` : undefined}
                onChange={updateTitles}
              />
            ) : (
              <>
                <label
                  htmlFor={`${projectFieldId}-title`}
                  className="text-[13px] font-medium text-ink"
                >
                  Title
                </label>
                <div
                  data-value={`${draft.title} `}
                  className="grid min-w-0 text-sm wrap-anywhere *:[grid-area:1/1] after:invisible after:border after:px-2.5 after:py-1.75 after:whitespace-pre-wrap after:content-[attr(data-value)] after:[grid-area:1/1]"
                >
                  <textarea
                    id={`${projectFieldId}-title`}
                    dir="auto"
                    ref={titleInput}
                    rows={1}
                    value={draft.title}
                    readOnly={create.isPending}
                    aria-invalid={problems.title ? true : undefined}
                    aria-describedby={
                      problems.title ? `${projectFieldId}-err` : undefined
                    }
                    onChange={(e) => edit({ title: oneLine(e.target.value) })}
                    onPaste={(e) => {
                      const text = e.clipboardData.getData("text");
                      if (!/[\r\n]/.test(text)) return;
                      e.preventDefault();
                      const lines =
                        draft.title.trim() === ""
                          ? parsePastedTitles(text)
                          : [];
                      justPasted.current = lines.length >= 2;
                      document.execCommand("insertText", false, oneLine(text));
                      justPasted.current = false;
                      setPasted(lines.length >= 2 ? lines : null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" || composing(e.nativeEvent)) return;
                      e.preventDefault();
                      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey)
                        return;
                      if (!queued && !e.repeat)
                        formRef.current?.requestSubmit();
                    }}
                    maxLength={500}
                    autoComplete="off"
                    className="min-w-0 resize-none overflow-hidden rounded-md border border-field-boundary bg-surface px-2.5 py-1.75 text-sm text-ink wrap-anywhere aria-invalid:border-danger"
                  />
                </div>
              </>
            )}
            <div aria-live="polite" className="empty:sr-only">
              {pasted && !inList && (
                <div className="flex flex-wrap items-center gap-2 text-xs text-ink-muted">
                  <span>{pasted.length} lines pasted.</span>
                  <Button
                    type="button"
                    className="h-7 px-2 text-xs"
                    onClick={() =>
                      updateTitles(
                        pasted.map((title) => ({
                          id: idempotencyKey(),
                          title,
                        })),
                        0,
                      )
                    }
                  >
                    Create {pasted.length} tasks
                  </Button>
                </div>
              )}
              {problems.title && (
                <p id={`${projectFieldId}-err`} className="text-xs text-danger">
                  {problems.title}
                </p>
              )}
            </div>
          </div>
          <div key={`${created}-${revision}`} data-field="description">
            <Suspense fallback={<div className="min-h-24" />}>
              <ComposeMarkdownField
                key={project?.id}
                project={project}
                label="Description"
                placeholder="Add description…"
                defaultValue={draft.description}
                readOnly={create.isPending}
                error={problems.description}
                onChange={(description) => edit({ description })}
              />
            </Suspense>
          </div>
          <DraftWarning saved={draftSaved} />
          {!submissionPending && hidden?.(resolved) && (
            <p className="text-sm">This task will not appear in this list.</p>
          )}
          <div className="flex flex-wrap items-start gap-2 *:min-w-0">
            <PropertyRow
              statuses={statuses?.data ?? []}
              fallback={fallback}
              assigneeGroups={assigneeGroups}
              checkingName={checkingName}
              draft={{
                ...resolved,
                assigneeId:
                  members?.isSuccess && !checkingAssignee && !actorsFailed
                    ? assigneeId
                    : chosenAssigneeId,
              }}
              problems={problems}
              edit={edit}
              statusError={statuses?.isError ?? false}
              membersError={members?.isError ?? false}
              actorsError={actorsFailed}
              retryStatuses={() => void statuses?.refetch()}
              retryMembers={() => {
                if (members?.isError) void members.refetch();
                if (actors.isError) void actors.refetch();
              }}
            />
            <div data-field="delegateId" className="max-w-68 [&_label]:sr-only">
              <SelectField
                label="Delegate"
                value={delegateId ?? ""}
                error={problems.delegateId}
                disabled={!members?.isSuccess || create.isPending}
                onChange={(e) =>
                  edit({ delegateId: (e.target.value as ActorId) || null })
                }
              >
                <option value="">Delegate to…</option>
                <DelegateOptions {...candidates} prefix="Delegate: " />
              </SelectField>
            </div>
            <PropertyChip
              field="labelIds"
              label="Labels"
              value={
                chosenLabels.map(({ name }) => name).join(", ") || "Labels"
              }
              disabled={!teamLabels?.isSuccess || create.isPending}
              problem={problems.labelIds}
              retry={
                teamLabels?.isError
                  ? () => void teamLabels.refetch()
                  : undefined
              }
            >
              <LabelChoices
                labels={labels}
                selected={draft.labelIds}
                onToggle={(label) =>
                  edit({
                    labelIds: toggledLabel(draft.labelIds, label, labels),
                  })
                }
              />
            </PropertyChip>
            <label
              data-field="dueOn"
              className="flex min-h-9 max-w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-field-boundary bg-surface px-2.5 py-1 text-sm"
            >
              Due date
              <input
                type="date"
                readOnly={create.isPending}
                value={draft.dueOn ?? ""}
                onChange={(event) =>
                  edit({ dueOn: event.target.value || null })
                }
                className="max-w-full min-w-0"
              />
            </label>
            {(problems.dueOn || (partDate && draft.dueOn === null)) && (
              <p role="alert" className="basis-full text-xs text-danger">
                {problems.dueOn ?? "The due date is not complete."}
              </p>
            )}
            <div data-field="outcomeId" className="max-w-56 [&_label]:sr-only">
              <SelectField
                label="Project"
                value={eligibleOutcomeId(draft, shownOutcomes ?? []) ?? ""}
                disabled={shownOutcomes === undefined}
                error={
                  problems.outcomeId ??
                  (outcomes.isError ? "Couldn't load options." : undefined)
                }
                onChange={(event) =>
                  edit({
                    outcomeId: (event.target.value || null) as OutcomeId | null,
                  })
                }
              >
                <option value="">
                  {draft.outcomeId !== null && shownOutcomes === undefined
                    ? "Project unavailable"
                    : "No project"}
                </option>
                {shownOutcomes?.map((outcome) => (
                  <option key={outcome.id} value={outcome.id}>
                    {outcome.name}
                  </option>
                ))}
              </SelectField>
              {outcomes.isError ? (
                <Button
                  variant="ghost"
                  className="mt-1"
                  onClick={() => void outcomes.refetch()}
                >
                  Retry
                </Button>
              ) : null}
            </div>
            {templates?.isSuccess && templates.data.length > 0 && (
              <Menu open={menuOpen} onOpenChange={setMenuOpen}>
                <MenuTrigger
                  ref={templateButton}
                  disabled={create.isPending}
                  className="h-9 rounded-md border border-field-boundary bg-surface px-2.5 text-sm hover:bg-hover"
                >
                  Template
                </MenuTrigger>
                <MenuContent align="start" onCloseAutoFocus={restoreFocus}>
                  {templates.data.map((item, index) => (
                    <MenuItem
                      key={item.id}
                      ref={index === 0 ? focusMenuStart : undefined}
                      onSelect={() => {
                        const last = lastTemplate.current;
                        const { title, description, titles } = draft;
                        if (
                          (title || description || titles?.length) &&
                          (titles?.length ||
                            title !== last?.title ||
                            description !== last.description)
                        )
                          setReplacement(item);
                        else applyTemplate(item);
                      }}
                    >
                      <span className="truncate">{item.name}</span>
                    </MenuItem>
                  ))}
                </MenuContent>
              </Menu>
            )}
          </div>
          {project && delegateId && (
            <div key={created} data-field="handoffNote">
              <ProjectMarkdownField
                project={project}
                label="Hand-off note (optional)"
                placeholder="What they need to know."
                defaultValue={draft.handoffNote}
                readOnly={create.isPending}
                error={problems.handoffNote}
                onChange={(handoffNote) => edit({ handoffNote })}
              />
            </div>
          )}
        </div>
        <div className="px-4 empty:hidden">
          <ErrorAlert
            error={
              sessionIsCurrent
                ? unplacedError
                : new Error("Reopen New task to continue.")
            }
          />
        </div>
        <p role="status" className={statusText ? "px-4 text-xs" : "sr-only"}>
          {statusText}
        </p>
        {loadingTeamOptions ? (
          <p id={loadingMessageId} role="status" className="px-4 text-xs">
            {queued !== null
              ? "Loading team options. Your task will be created when they finish."
              : "Loading team options. Create is available when they finish."}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2 px-4">
          {edited || keptComposeDraft(me.id) !== emptyDraft ? (
            <Button
              variant="ghost"
              disabled={create.isPending}
              onClick={() => {
                if (session?.isCurrent()) forgetComposeDraft();
                onDiscard();
              }}
            >
              Discard
            </Button>
          ) : null}
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            <DialogClose asChild>
              <Button disabled={create.isPending && !inList}>Cancel</Button>
            </DialogClose>
            <Button
              type="submit"
              variant="primary"
              disabled={submissionPending || !sessionIsCurrent}
              aria-describedby={
                loadingTeamOptions ? loadingMessageId : undefined
              }
            >
              {submitLabel}
            </Button>
            {!inList && (
              <Button
                ref={moreButton}
                type="submit"
                disabled={submissionPending || !sessionIsCurrent}
              >
                Create more
              </Button>
            )}
          </div>
        </div>
      </form>
      <Dialog
        open={!!replacement}
        onOpenChange={() => setReplacement(undefined)}
      >
        <DialogContent
          title="Replace the title and description?"
          onCloseAutoFocus={restoreFocus}
        >
          <div className="flex justify-end gap-2">
            <DialogClose asChild>
              <Button>Cancel</Button>
            </DialogClose>
            <Button
              variant="primary"
              onClick={() => replacement && applyTemplate(replacement)}
            >
              Replace
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </DialogContent>
  );
}

function TitleList({
  titles,
  pending,
  errId,
  onChange,
}: {
  titles: readonly ComposeTitle[];
  pending: boolean;
  errId: string | undefined;
  onChange: (
    next: ComposeTitle[] | undefined,
    focus?: number | "title" | null,
    joinedTitle?: string,
  ) => void;
}) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[13px] font-medium text-ink">
          Titles ({titles.length})
        </span>
        <Button
          type="button"
          variant="ghost"
          disabled={pending}
          onClick={() =>
            onChange(
              undefined,
              "title",
              oneLine(titles.map((t) => t.title).join(" ")),
            )
          }
        >
          Use one title
        </Button>
      </div>
      <ul className="grid gap-1.5">
        {titles.map((item, i) => (
          <li key={item.id} className="flex min-w-0 items-center gap-1.5">
            <input
              type="text"
              dir="auto"
              value={item.title}
              readOnly={pending}
              aria-label={`Task ${i + 1} title`}
              aria-invalid={
                (errId !== undefined &&
                  (!item.title.trim() ||
                    item.title.trim().length > maxTitleLength)) ||
                undefined
              }
              aria-describedby={errId}
              onChange={(e) =>
                onChange(
                  titles.map((t, j) =>
                    j === i ? { id: t.id, title: oneLine(e.target.value) } : t,
                  ),
                )
              }
              autoComplete="off"
              className="min-w-0 flex-1 rounded-md border border-field-boundary bg-surface px-2.5 py-1.5 text-sm text-ink aria-invalid:border-danger"
            />
            <Button
              type="button"
              variant="ghost"
              disabled={pending}
              aria-label={`Remove ${item.title || `task ${i + 1}`}`}
              onClick={() => {
                const next = titles.filter((_, j) => j !== i);
                onChange(
                  next.length ? next : undefined,
                  next.length ? Math.min(i, next.length - 1) : "title",
                  next.length ? undefined : "",
                );
              }}
              className="h-8 w-8 shrink-0 px-0"
            >
              ×
            </Button>
          </li>
        ))}
      </ul>
      <p className="text-xs text-ink-muted">
        The team, description, and fields below apply to every task.
      </p>
    </>
  );
}

const noMentions = {
  people: [],
  tasks: [],
  projectKeys: [],
  personName: () => undefined,
};

type ComposeMarkdownProps = Omit<
  ComponentProps<typeof MarkdownField>,
  "mentions"
>;

function ComposeMarkdownField({
  project,
  ...props
}: ComposeMarkdownProps & { project: Project | null }) {
  return project ? (
    <ProjectMarkdownField project={project} {...props} />
  ) : (
    <MarkdownField mentions={noMentions} {...props} />
  );
}

function ProjectMarkdownField({
  project,
  ...props
}: ComposeMarkdownProps & { project: Project }) {
  return <MarkdownField mentions={useMentionSource(project)} {...props} />;
}

function PropertyRow({
  statuses,
  fallback,
  assigneeGroups,
  checkingName,
  draft,
  problems,
  edit,
  statusError,
  membersError,
  actorsError,
  retryStatuses,
  retryMembers,
}: {
  statuses: readonly Status[];
  fallback: Status | null;
  assigneeGroups: ReturnType<typeof useTeamActors>;
  checkingName: string | null;
  draft: ComposeDraft;
  problems: ComposeProblems;
  edit: Edit;
  statusError: boolean;
  membersError: boolean;
  actorsError: boolean;
  retryStatuses: () => void;
  retryMembers: () => void;
}) {
  const defaultLabel =
    fallback === null ? "Default" : `Default (${fallback.name})`;
  const status = statuses.find(({ id }) => id === draft.statusId);
  const allAssignees = [...assigneeGroups.members, ...assigneeGroups.others];
  return (
    <>
      <PropertyChip
        field="statusId"
        label="Status"
        icon={<StatusDot status={status ?? fallback ?? undefined} />}
        value={status?.name ?? defaultLabel}
        disabled={statusError || statuses.length === 0}
        problem={problems.statusId}
        retry={statusError ? retryStatuses : undefined}
      >
        <MenuItem
          current={draft.statusId === null}
          onSelect={() => edit({ statusId: null })}
        >
          <StatusDot status={fallback ?? undefined} />
          <span className="truncate">{defaultLabel}</span>
        </MenuItem>
        <StatusChoices
          statuses={statuses}
          current={draft.statusId}
          onChoose={(statusId) => edit({ statusId })}
        />
      </PropertyChip>
      <PropertyChip
        field="priority"
        label="Priority"
        icon={<PriorityIcon priority={draft.priority} decorative />}
        value={priorityOf(draft.priority).label}
        problem={problems.priority}
      >
        <PriorityChoices
          current={draft.priority}
          onChoose={(priority) => edit({ priority })}
        />
      </PropertyChip>
      <PropertyChip
        field="assigneeId"
        label="Assignee"
        icon={
          <svg
            viewBox="0 0 16 16"
            aria-hidden
            className="size-4 shrink-0 text-ink-muted"
          >
            <path
              d="M8 8a2.75 2.75 0 1 0 0-5.5A2.75 2.75 0 0 0 8 8Zm-5 5.5c.5-2.25 2.5-3.5 5-3.5s4.5 1.25 5 3.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        }
        value={
          checkingName ??
          allAssignees.find(({ id }) => id === draft.assigneeId)?.displayName ??
          "Unassigned"
        }
        disabled={membersError}
        problem={problems.assigneeId}
        retry={membersError || actorsError ? retryMembers : undefined}
      >
        <ActorChoices
          groupAgents
          actors={assigneeGroups.members}
          others={assigneeGroups.others}
          current={draft.assigneeId}
          emptyMessage="No active people can be assigned here."
          onChoose={(assigneeId) => edit({ assigneeId })}
        />
      </PropertyChip>
    </>
  );
}

export function PropertyChip({
  field,
  label,
  icon,
  value,
  disabled = false,
  problem,
  retry,
  children,
}: {
  field: ComposeField;
  label: string;
  icon?: ReactNode;
  value: string;
  disabled?: boolean;
  problem?: string | undefined;
  retry?: (() => void) | undefined;
  children: ReactNode;
}) {
  const messageId = useId();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const changeOpen = (next: boolean) => {
    flushSync(() => setOpen(next));
    if (!next) trigger.current?.focus();
  };
  const message = problem ?? (retry ? "Couldn't load options." : undefined);
  return (
    <div
      data-field={field}
      className="flex max-w-56 flex-col items-start gap-1"
    >
      <Menu open={open} onOpenChange={changeOpen}>
        <MenuTrigger
          ref={trigger}
          disabled={disabled}
          aria-label={label === value ? label : `${label}: ${value}`}
          title={value}
          aria-invalid={message === undefined ? undefined : true}
          aria-describedby={message === undefined ? undefined : messageId}
          className="flex h-9 max-w-full items-center gap-2 rounded-md border border-field-boundary bg-surface px-2.5 text-sm hover:bg-hover disabled:opacity-50 aria-invalid:border-danger"
        >
          {icon}
          <bdi className="truncate">{value}</bdi>
        </MenuTrigger>
        <MenuContent
          align="start"
          collisionPadding={8}
          className="max-w-[min(16rem,var(--radix-dropdown-menu-content-available-width))]"
        >
          {children}
        </MenuContent>
      </Menu>
      {message === undefined ? null : (
        <p id={messageId} className="text-xs text-danger">
          {message}
        </p>
      )}
      {retry ? (
        <Button variant="ghost" onClick={retry}>
          Retry
        </Button>
      ) : null}
    </div>
  );
}
