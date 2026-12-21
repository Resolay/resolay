import {
  type ActorId,
  type CreateTask,
  createTaskRoute,
  type OutcomeId,
  type Priority,
  type Project,
  type ProjectId,
  type ProjectMember,
  type Status,
  type StatusId,
} from "@resolay/schema";
import {
  type QueryClient,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  type FormEvent,
  Suspense,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  api,
  captureSession,
  discardRefusedOutcome,
  invalidateOutcomeProgress,
  membersQuery,
  meQuery,
  outcomesQuery,
  projectById,
  projectsQuery,
  statusesQuery,
} from "../api.ts";
import {
  type ComposeContext,
  type ComposeDraft,
  type ComposeField,
  type ComposeProblems,
  createBody,
  defaultStatusOf,
  eligibleOutcomeId,
  firstProblem,
  forgetComposeDraft,
  hasContent,
  inContext,
  inProject,
  keepComposeDraft,
  keptComposeDraft,
  missingFields,
  refusedFields,
} from "../compose-draft.ts";
import { Button } from "./button.tsx";
import { DialogClose, DialogContent } from "./dialog.tsx";
import { MarkdownField, SelectField } from "./fields.tsx";
import { ErrorAlert } from "./form-alert.tsx";
import { useMentionSource } from "./markdown.tsx";
import { priorities } from "./priority.tsx";
import { TextField } from "./text-field.tsx";

function activeMemberIds(members: readonly ProjectMember[]): Set<ActorId> {
  return new Set(
    members
      .filter(({ actor }) => actor.deactivatedAt === null)
      .map(({ actor }) => actor.id),
  );
}

function openingDraft(
  queryClient: QueryClient,
  userId: ActorId,
  projects: readonly Project[],
  context: ComposeContext | null,
): ComposeDraft {
  const kept = keptComposeDraft(userId);
  const stillVisible =
    kept.projectId === null || projectById(projects, kept.projectId)
      ? kept
      : inProject(kept, null, new Set());
  if (context === null) return stillVisible;
  const project = projectById(projects, context.projectId);
  if (project === undefined) return stillVisible;
  const members =
    queryClient.getQueryData(membersQuery(project.key).queryKey) ?? [];
  return inContext(stillVisible, context, activeMemberIds(members));
}

type Edit = (patch: Partial<ComposeDraft>) => void;

export function TaskComposeDialog({
  context,
  onCreated,
  onDiscard,
  onCloseAutoFocus,
}: {
  context: ComposeContext | null;
  onCreated: (identifier: string) => void;
  onDiscard: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const queryClient = useQueryClient();
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const [session] = useState(() => captureSession(queryClient));
  const [draft, setDraft] = useState(() =>
    openingDraft(queryClient, me.id, projects, context),
  );
  const [problems, setProblems] = useState<ComposeProblems>({});
  const [waitingToSubmit, setWaitingToSubmit] = useState(false);
  const waitingRef = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const projectFieldId = useId();
  const project =
    draft.projectId === null
      ? null
      : (projectById(projects, draft.projectId) ?? null);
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
  const checkingAssignee =
    draft.assigneeId !== null && (members?.isPending || members?.isFetching);
  const assigneeId =
    members?.isSuccess &&
    !members.isFetching &&
    members.data.some(
      ({ actor }) =>
        actor.id === draft.assigneeId && actor.deactivatedAt === null,
    )
      ? draft.assigneeId
      : null;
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

  useEffect(() => {
    if (session?.isCurrent()) keepComposeDraft(session.userId, draft);
  }, [draft, session]);

  useEffect(() => {
    if (
      !members?.isSuccess ||
      checkingAssignee ||
      draft.assigneeId === assigneeId
    )
      return;
    setDraft((current) =>
      current.projectId === draft.projectId &&
      current.assigneeId === draft.assigneeId
        ? { ...current, assigneeId }
        : current,
    );
  }, [
    members?.isSuccess,
    checkingAssignee,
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

  function focusField(field: ComposeField) {
    formRef.current
      ?.closest('[role="dialog"]')
      ?.querySelector<HTMLElement>(
        `[data-field="${field}"] :is(input, select, [role="textbox"])`,
      )
      ?.focus();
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
    setDraft((current) => ({ ...current, ...patch }));
    clearProblems(Object.keys(patch));
  };

  function chooseProject(projectId: ProjectId | null) {
    waitingRef.current = false;
    setWaitingToSubmit(false);
    setDraft((current) => inProject(current, projectId));
    clearProblems(["projectId", "statusId", "assigneeId", "outcomeId"]);
  }

  const create = useMutation({
    mutationFn: (body: CreateTask) => {
      if (!session?.isCurrent())
        throw new Error("Reopen New task to continue.");
      return api.request(createTaskRoute, { body });
    },
    onSuccess: async ({ task }) => {
      if (!session?.isCurrent()) return;
      invalidateOutcomeProgress(queryClient, session, task.outcomeId);
      await queryClient.invalidateQueries({ queryKey: ["tasks"] });
      if (!session.isCurrent()) return;
      forgetComposeDraft();
      onCreated(task.identifier);
    },
    onError: async (error, body) => {
      const refused = await discardRefusedOutcome(
        queryClient,
        session,
        projectById(projects, body.projectId)?.key,
        body.outcomeId,
        error,
      );
      if (!session?.isCurrent()) return;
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
      ? create.error
      : null;
  const submissionPending =
    create.isPending ||
    checkingOutcomes ||
    checkingAssignee ||
    (project !== null && (!statuses?.isSuccess || members?.isError));

  useEffect(() => {
    if (!waitingToSubmit || !waitingRef.current) return;
    if (
      !sessionIsCurrent ||
      outcomes.isError ||
      statuses?.isError ||
      members?.isError
    ) {
      waitingRef.current = false;
      setWaitingToSubmit(false);
      return;
    }
    if (submissionPending) return;
    waitingRef.current = false;
    setWaitingToSubmit(false);
    formRef.current?.requestSubmit();
  }, [
    waitingToSubmit,
    sessionIsCurrent,
    outcomes.isError,
    statuses?.isError,
    members?.isError,
    submissionPending,
  ]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (create.isPending || !session?.isCurrent()) return;
    if (submissionPending) {
      if (!outcomes.isError && !statuses?.isError && !members?.isError) {
        waitingRef.current = true;
        setWaitingToSubmit(true);
      }
      return;
    }
    const missing = missingFields(draft);
    if (draft.projectId === null || firstProblem(missing) !== null) {
      showProblems(missing);
      return;
    }
    setProblems({});
    create.mutate(
      createBody(
        { ...draft, projectId: draft.projectId, assigneeId },
        eligibleOutcomes ?? [],
      ),
    );
  }

  return (
    <DialogContent
      title="New task"
      placement="compose"
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        focusField(draft.projectId === null ? "projectId" : "title");
      }}
      onCloseAutoFocus={onCloseAutoFocus}
      onEscapeKeyDown={(event) => {
        if (create.isPending) event.preventDefault();
      }}
      onInteractOutside={(event) => {
        if (create.isPending) event.preventDefault();
      }}
      titleStart={
        <span data-field="projectId" className="min-w-0">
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
            className="h-7 max-w-56 truncate rounded-md border border-field-boundary bg-surface px-2 text-[13px] font-medium text-ink aria-invalid:border-danger"
          >
            <option value="">Choose a team</option>
            {projects.map((each) => (
              <option key={each.id} value={each.id}>
                {each.name}
              </option>
            ))}
          </select>
          <span aria-hidden className="ml-2 text-ink-faint">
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
        <div className="grid min-h-0 scroll-py-2 gap-3 overflow-y-auto px-4 pb-1 [scrollbar-gutter:stable]">
          <div data-field="title">
            <TextField
              label="Title"
              value={draft.title}
              onChange={(event) => edit({ title: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  formRef.current?.requestSubmit();
                }
              }}
              maxLength={500}
              autoComplete="off"
              error={problems.title}
            />
          </div>
          <div data-field="description">
            <Suspense fallback={<div className="min-h-24" />}>
              {project === null ? (
                <DescriptionEditor
                  mentions={noMentions}
                  draft={draft}
                  error={problems.description}
                  edit={edit}
                  onSubmit={() => formRef.current?.requestSubmit()}
                />
              ) : (
                <ProjectDescription
                  key={project.id}
                  project={project}
                  draft={draft}
                  error={problems.description}
                  edit={edit}
                  onSubmit={() => formRef.current?.requestSubmit()}
                />
              )}
            </Suspense>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <PropertyRow
              statuses={statuses?.data ?? []}
              members={members?.data ?? []}
              draft={draft}
              problems={problems}
              edit={edit}
              statusError={statuses?.isError ?? false}
              membersError={members?.isError ?? false}
              retryStatuses={() => void statuses?.refetch()}
              retryMembers={() => void members?.refetch()}
            />
            <div data-field="outcomeId" className="min-w-0">
              <SelectField
                label="Project"
                value={eligibleOutcomeId(draft, eligibleOutcomes ?? []) ?? ""}
                disabled={eligibleOutcomes === undefined}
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
                <option value="">No project</option>
                {eligibleOutcomes?.map((outcome) => (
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
          </div>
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
        <div className="flex flex-wrap items-center gap-2 px-4">
          {hasContent(draft) ? (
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
          <div className="ml-auto flex gap-2">
            <DialogClose asChild>
              <Button disabled={create.isPending}>Cancel</Button>
            </DialogClose>
            <Button
              type="submit"
              variant="primary"
              disabled={submissionPending || !sessionIsCurrent}
            >
              Create task
            </Button>
          </div>
        </div>
      </form>
    </DialogContent>
  );
}

const noMentions = {
  people: [],
  tasks: [],
  projectKeys: [],
  personName: () => undefined,
};

function ProjectDescription({
  project,
  ...props
}: {
  project: Project;
  draft: ComposeDraft;
  error: string | undefined;
  edit: Edit;
  onSubmit: () => void;
}) {
  return <DescriptionEditor mentions={useMentionSource(project)} {...props} />;
}

function DescriptionEditor({
  mentions,
  draft,
  error,
  edit,
  onSubmit,
}: {
  mentions: typeof noMentions | ReturnType<typeof useMentionSource>;
  onSubmit: () => void;
  draft: ComposeDraft;
  error: string | undefined;
  edit: Edit;
}) {
  return (
    <MarkdownField
      label="Description"
      onSubmit={onSubmit}
      placeholder="Add description…"
      defaultValue={draft.description}
      mentions={mentions}
      error={error}
      onChange={(description) => edit({ description })}
    />
  );
}

function PropertyRow({
  statuses,
  members,
  draft,
  problems,
  edit,
  statusError,
  membersError,
  retryStatuses,
  retryMembers,
}: {
  statuses: readonly Status[];
  members: readonly ProjectMember[];
  draft: ComposeDraft;
  problems: ComposeProblems;
  edit: Edit;
  statusError: boolean;
  membersError: boolean;
  retryStatuses: () => void;
  retryMembers: () => void;
}) {
  const fallback = defaultStatusOf(statuses);
  const active = members.filter(({ actor }) => actor.deactivatedAt === null);
  return (
    <>
      <div data-field="statusId">
        <SelectField
          label="Status"
          value={draft.statusId ?? ""}
          disabled={statusError || statuses.length === 0}
          error={
            problems.statusId ??
            (statusError ? "Couldn't load options." : undefined)
          }
          onChange={(event) =>
            edit({
              statusId:
                event.target.value === ""
                  ? null
                  : (event.target.value as StatusId),
            })
          }
        >
          <option value="">
            {fallback === null ? "Default" : `Default (${fallback.name})`}
          </option>
          {[...statuses]
            .sort((a, b) => a.position - b.position)
            .map((status) => (
              <option key={status.id} value={status.id}>
                {status.name}
              </option>
            ))}
        </SelectField>
        {statusError ? (
          <Button variant="ghost" className="mt-1" onClick={retryStatuses}>
            Retry
          </Button>
        ) : null}
      </div>
      <div data-field="priority">
        <SelectField
          label="Priority"
          value={String(draft.priority)}
          error={problems.priority}
          onChange={(event) =>
            edit({ priority: Number(event.target.value) as Priority })
          }
        >
          {priorities.map((priority) => (
            <option key={priority.value} value={priority.value}>
              {priority.label}
            </option>
          ))}
        </SelectField>
      </div>
      <div data-field="assigneeId">
        <SelectField
          label="Assignee"
          value={draft.assigneeId ?? ""}
          disabled={membersError || members.length === 0}
          error={
            problems.assigneeId ??
            (membersError ? "Couldn't load options." : undefined)
          }
          onChange={(event) =>
            edit({
              assigneeId:
                event.target.value === ""
                  ? null
                  : (event.target.value as ActorId),
            })
          }
        >
          <option value="">No assignee</option>
          {active.map(({ actor }) => (
            <option key={actor.id} value={actor.id}>
              {actor.displayName}
            </option>
          ))}
        </SelectField>
        {membersError ? (
          <Button variant="ghost" className="mt-1" onClick={retryMembers}>
            Retry
          </Button>
        ) : null}
      </div>
    </>
  );
}
