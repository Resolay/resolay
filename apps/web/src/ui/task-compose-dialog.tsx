import {
  type ActorId,
  type CreateTask,
  createTaskRoute,
  type Outcome,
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
  membersQuery,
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
  projects: readonly Project[],
  context: ComposeContext | null,
): ComposeDraft {
  const stored = keptComposeDraft();
  const kept = { ...stored, outcomeId: stored.outcomeId ?? null };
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
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const [draft, setDraft] = useState(() =>
    openingDraft(queryClient, projects, context),
  );
  const [problems, setProblems] = useState<ComposeProblems>({});
  const formRef = useRef<HTMLFormElement>(null);
  const projectFieldId = useId();
  const project =
    draft.projectId === null
      ? null
      : (projectById(projects, draft.projectId) ?? null);

  useEffect(() => keepComposeDraft(draft), [draft]);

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

  const latestChoice = useRef<ProjectId | null>(null);

  async function membersOf(project: Project): Promise<ProjectMember[]> {
    try {
      const [members] = await Promise.all([
        queryClient.ensureQueryData(membersQuery(project.key)),
        queryClient.ensureQueryData(statusesQuery(project.key)),
      ]);
      return members;
    } catch {
      return [];
    }
  }

  async function chooseProject(projectId: ProjectId | null) {
    latestChoice.current = projectId;
    const chosen =
      projectId === null ? undefined : projectById(projects, projectId);
    const [members, outcomes] =
      chosen === undefined
        ? [[], []]
        : await Promise.all([
            membersOf(chosen),
            queryClient
              .ensureQueryData(outcomesQuery(chosen.key))
              .catch(() => []),
          ]);
    if (latestChoice.current !== projectId) return;
    setDraft((current) =>
      inProject(
        current,
        projectId,
        activeMemberIds(members),
        new Set(outcomes.map((outcome) => outcome.id)),
      ),
    );
    clearProblems(["projectId", "statusId", "assigneeId"]);
  }

  const create = useMutation({
    mutationFn: (body: CreateTask) => api.request(createTaskRoute, { body }),
    onSuccess: async ({ task }) => {
      forgetComposeDraft();
      await queryClient.invalidateQueries({ queryKey: ["tasks"] });
      onCreated(task.identifier);
    },
    onError: (error) => showProblems(refusedFields(error)),
  });
  const unplacedError =
    create.error !== null && firstProblem(refusedFields(create.error)) === null
      ? create.error
      : null;

  const noPropertiesYet = (
    <PropertyRow
      statuses={[]}
      members={[]}
      outcomes={[]}
      draft={draft}
      problems={problems}
      edit={edit}
    />
  );

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (create.isPending) return;
    const missing = missingFields(draft);
    if (draft.projectId === null || firstProblem(missing) !== null) {
      showProblems(missing);
      return;
    }
    setProblems({});
    create.mutate(createBody({ ...draft, projectId: draft.projectId }));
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
              void chooseProject(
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
          {project === null ? (
            noPropertiesYet
          ) : (
            <Suspense fallback={noPropertiesYet}>
              <ProjectProperties
                project={project}
                draft={draft}
                problems={problems}
                edit={edit}
              />
            </Suspense>
          )}
        </div>
        <div className="px-4 empty:hidden">
          <ErrorAlert error={unplacedError} />
        </div>
        <div className="flex flex-wrap items-center gap-2 px-4">
          {hasContent(draft) ? (
            <Button
              variant="ghost"
              disabled={create.isPending}
              onClick={() => {
                forgetComposeDraft();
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
            <Button type="submit" variant="primary" disabled={create.isPending}>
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

function ProjectProperties({
  project,
  ...props
}: {
  project: Project;
  draft: ComposeDraft;
  problems: ComposeProblems;
  edit: Edit;
}) {
  const { data: statuses } = useSuspenseQuery(statusesQuery(project.key));
  const { data: members } = useSuspenseQuery(membersQuery(project.key));
  const { data: outcomes } = useSuspenseQuery(outcomesQuery(project.key));
  return (
    <PropertyRow
      statuses={statuses}
      members={members}
      outcomes={outcomes}
      {...props}
    />
  );
}

function PropertyRow({
  statuses,
  members,
  outcomes,
  draft,
  problems,
  edit,
}: {
  statuses: readonly Status[];
  members: readonly ProjectMember[];
  outcomes: readonly Outcome[];
  draft: ComposeDraft;
  problems: ComposeProblems;
  edit: Edit;
}) {
  const fallback = defaultStatusOf(statuses);
  const active = members.filter(({ actor }) => actor.deactivatedAt === null);
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <div data-field="statusId">
        <SelectField
          label="Status"
          value={draft.statusId ?? ""}
          disabled={statuses.length === 0}
          error={problems.statusId}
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
          disabled={members.length === 0}
          error={problems.assigneeId}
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
      </div>
      <div data-field="outcomeId">
        <SelectField
          label="Project"
          value={draft.outcomeId ?? ""}
          disabled={draft.projectId === null}
          error={problems.outcomeId}
          onChange={(event) =>
            edit({
              outcomeId:
                event.target.value === ""
                  ? null
                  : (event.target.value as OutcomeId),
            })
          }
        >
          <option value="">No project</option>
          {outcomes.map((outcome) => (
            <option key={outcome.id} value={outcome.id}>
              {outcome.name}
            </option>
          ))}
        </SelectField>
      </div>
    </div>
  );
}
