import {
  type ActorId,
  type CreateTask,
  createTaskRoute,
  type Project,
  type ProjectId,
  type ProjectMember,
  type Status,
} from "@resolay/schema";
import {
  type QueryClient,
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  type FormEvent,
  type ReactNode,
  Suspense,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  api,
  membersQuery,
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
import { MarkdownField } from "./fields.tsx";
import { ErrorAlert } from "./form-alert.tsx";
import { useMentionSource } from "./markdown.tsx";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "./menu.tsx";
import { PriorityIcon, priorities, priorityOf } from "./priority.tsx";
import { StatusDot } from "./status-dot.tsx";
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
  const kept = keptComposeDraft();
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
        `[data-field="${field}"] :is(input, select, [role="textbox"]), [data-field="${field}"] > button`,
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
    const members = chosen === undefined ? [] : await membersOf(chosen);
    if (latestChoice.current !== projectId) return;
    setDraft((current) =>
      inProject(current, projectId, activeMemberIds(members)),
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
            Project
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
            <option value="">Choose a project</option>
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
          <div data-field="description" ref={revealDescriptionOnFocus}>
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

function revealDescriptionOnFocus(field: HTMLDivElement | null) {
  if (field === null) return;
  const scroller = field.parentElement;
  if (scroller === null) return;

  const reveal = (event: FocusEvent) => {
    const editor = event.target;
    if (
      editor instanceof HTMLElement &&
      editor.getAttribute("role") === "textbox" &&
      editor.offsetHeight <= scroller.clientHeight
    ) {
      editor.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  };

  field.addEventListener("focusin", reveal);
  return () => field.removeEventListener("focusin", reveal);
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
  return <PropertyRow statuses={statuses} members={members} {...props} />;
}

function PropertyRow({
  statuses,
  members,
  draft,
  problems,
  edit,
}: {
  statuses: readonly Status[];
  members: readonly ProjectMember[];
  draft: ComposeDraft;
  problems: ComposeProblems;
  edit: Edit;
}) {
  const fallback = defaultStatusOf(statuses);
  const status =
    draft.statusId === null
      ? fallback
      : statuses.find((each) => each.id === draft.statusId);
  const active = members.filter(({ actor }) => actor.deactivatedAt === null);
  const assignee = members.find(({ actor }) => actor.id === draft.assigneeId)
    ?.actor.displayName;
  return (
    <div className="flex min-w-0 flex-wrap items-start gap-2">
      <PropertyChip
        field="statusId"
        label="Status"
        value={status?.name ?? "Default"}
        icon={<StatusDot status={status ?? undefined} />}
        disabled={statuses.length === 0}
        error={problems.statusId}
      >
        <MenuItem onSelect={() => edit({ statusId: null })}>
          <StatusDot status={fallback ?? undefined} />
          <span className="truncate">
            {fallback === null ? "Default" : `Default (${fallback.name})`}
          </span>
        </MenuItem>
        {[...statuses]
          .sort((a, b) => a.position - b.position)
          .map((choice) => (
            <MenuItem
              key={choice.id}
              onSelect={() => edit({ statusId: choice.id })}
            >
              <StatusDot status={choice} />
              <span className="truncate">{choice.name}</span>
            </MenuItem>
          ))}
      </PropertyChip>
      <PropertyChip
        field="priority"
        label="Priority"
        value={priorityOf(draft.priority).label}
        icon={<PriorityIcon priority={draft.priority} decorative />}
        error={problems.priority}
      >
        {priorities.map((choice) => (
          <MenuItem
            key={choice.value}
            onSelect={() => edit({ priority: choice.value })}
          >
            <PriorityIcon priority={choice.value} decorative />
            {choice.label}
          </MenuItem>
        ))}
      </PropertyChip>
      <PropertyChip
        field="assigneeId"
        label="Assignee"
        value={assignee ?? "No assignee"}
        text={assignee ?? "Assignee"}
        icon={
          <svg
            viewBox="0 0 16 16"
            aria-hidden
            className="size-4 shrink-0 text-ink-muted"
          >
            <circle
              cx="8"
              cy="5"
              r="2.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
            />
            <path
              d="M3 13a5 5 0 0 1 10 0"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        }
        disabled={members.length === 0}
        error={problems.assigneeId}
      >
        <MenuItem onSelect={() => edit({ assigneeId: null })}>
          No assignee
        </MenuItem>
        {active.map(({ actor }) => (
          <MenuItem
            key={actor.id}
            onSelect={() => edit({ assigneeId: actor.id })}
          >
            <span className="truncate">{actor.displayName}</span>
          </MenuItem>
        ))}
      </PropertyChip>
    </div>
  );
}

function PropertyChip({
  field,
  label,
  value,
  text = value,
  icon,
  disabled,
  error,
  children,
}: {
  field: "statusId" | "priority" | "assigneeId";
  label: string;
  value: string;
  text?: string;
  icon: ReactNode;
  disabled?: boolean;
  error: string | undefined;
  children: ReactNode;
}) {
  const messageId = useId();
  return (
    <div
      data-field={field}
      className="grid min-w-0 max-w-full justify-items-start gap-1.5"
    >
      <Menu>
        <MenuTrigger
          disabled={disabled}
          aria-label={`${label}: ${value}`}
          aria-invalid={error === undefined ? undefined : true}
          aria-describedby={error === undefined ? undefined : messageId}
          className="flex h-7 min-w-26 max-w-full items-center gap-2 rounded-md border border-field-boundary bg-surface px-2 text-[13px] text-ink hover:bg-hover disabled:opacity-50 aria-invalid:border-danger sm:max-w-48"
        >
          {icon}
          <span className="truncate">{text}</span>
        </MenuTrigger>
        <MenuContent
          align="start"
          className="max-w-(--radix-dropdown-menu-content-available-width)"
        >
          {children}
        </MenuContent>
      </Menu>
      {error === undefined ? null : (
        <p id={messageId} className="text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
