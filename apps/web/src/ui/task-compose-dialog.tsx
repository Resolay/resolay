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
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  type FormEvent,
  type ReactNode,
  Suspense,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  api,
  memberOptionsQuery,
  projectById,
  projectsQuery,
  statusOptionsQuery,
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
import { type MentionSource, useProjectMentionSource } from "./markdown.tsx";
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
    queryClient.getQueryData(memberOptionsQuery(project.key).queryKey)?.items ??
    [];
  return inContext(stillVisible, context, activeMemberIds(members));
}

type Edit = (patch: Partial<ComposeDraft>) => void;

type PropertyField = "statusId" | "priority" | "assigneeId";

type PickerState = {
  pending: boolean;
  openField: PropertyField | null;
  onChange: (field: PropertyField | null) => void;
  onCloseAutoFocus: (event: Event) => void;
};

function focusField(form: HTMLFormElement | null, field: ComposeField) {
  const target = form
    ?.closest('[role="dialog"]')
    ?.querySelector<HTMLElement>(`[data-field="${field}"]`);
  target
    ?.querySelector<HTMLElement>(
      ':scope > button, input, select, [role="textbox"]',
    )
    ?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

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
  const [openField, setOpenField] = useState<PropertyField | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const pendingProblems = useRef<ComposeProblems | null>(null);
  const restorePickerFocus = useRef(true);
  const projectFieldId = useId();
  const project =
    draft.projectId === null
      ? null
      : (projectById(projects, draft.projectId) ?? null);
  const statuses = useQuery(
    project === null
      ? { queryKey: ["compose", "statuses"], queryFn: skipToken }
      : { ...statusOptionsQuery(project.key), refetchOnMount: "always" },
  );
  const members = useQuery(
    project === null
      ? { queryKey: ["compose", "members"], queryFn: skipToken }
      : { ...memberOptionsQuery(project.key), refetchOnMount: "always" },
  );

  const statusesVerified =
    statuses.isSuccess &&
    !statuses.data.saved &&
    statuses.fetchStatus === "idle";
  const membersVerified =
    members.isSuccess && !members.data.saved && members.fetchStatus === "idle";
  const statusId =
    !statusesVerified ||
    statuses.data.items.some(({ id }) => id === draft.statusId)
      ? draft.statusId
      : null;
  const assigneeId =
    !membersVerified ||
    members.data.items.some(
      ({ actor }) =>
        actor.id === draft.assigneeId && actor.deactivatedAt === null,
    )
      ? draft.assigneeId
      : null;
  if (statusId !== draft.statusId || assigneeId !== draft.assigneeId) {
    setDraft({ ...draft, statusId, assigneeId });
  }
  const unverifiedStatus = draft.statusId !== null && !statusesVerified;
  const unverifiedAssignee = draft.assigneeId !== null && !membersVerified;
  const hasUnverifiedProperties = unverifiedStatus || unverifiedAssignee;

  useEffect(() => keepComposeDraft(draft), [draft]);

  function closePicker() {
    restorePickerFocus.current = false;
    setOpenField(null);
  }

  function showProblems(found: ComposeProblems) {
    closePicker();
    pendingProblems.current = found;
    setProblems(found);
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
        queryClient.ensureQueryData(memberOptionsQuery(project.key)),
        queryClient.ensureQueryData(statusOptionsQuery(project.key)),
      ]);
      return members.items;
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

  useLayoutEffect(() => {
    if (create.isPending || pendingProblems.current !== problems) return;
    pendingProblems.current = null;
    const first = firstProblem(problems);
    if (first !== null) focusField(formRef.current, first);
  }, [create.isPending, problems]);

  const picker: PickerState = {
    pending: create.isPending,
    openField,
    onChange: (field) => {
      if (field !== null) restorePickerFocus.current = true;
      setOpenField(field);
    },
    onCloseAutoFocus: (event) => {
      if (!restorePickerFocus.current) event.preventDefault();
    },
  };

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (create.isPending || hasUnverifiedProperties) return;
    const missing = missingFields(draft);
    if (draft.projectId === null || firstProblem(missing) !== null) {
      showProblems(missing);
      return;
    }
    closePicker();
    setProblems({});
    create.mutate(createBody({ ...draft, projectId: draft.projectId }));
  }

  return (
    <DialogContent
      title="New task"
      placement="compose"
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        focusField(
          formRef.current,
          draft.projectId === null ? "projectId" : "title",
        );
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
                  members={members.data?.items ?? []}
                  draft={draft}
                  error={problems.description}
                  edit={edit}
                  onSubmit={() => formRef.current?.requestSubmit()}
                />
              )}
            </Suspense>
          </div>
          <PropertyRow
            statuses={statuses.data?.items ?? []}
            members={members.data?.items ?? []}
            draft={draft}
            problems={problems}
            edit={edit}
            picker={picker}
          />
          {unverifiedStatus && (
            <PropertyRecovery
              property="status"
              failed={statuses.isError || statuses.data?.saved === true}
              fetching={statuses.isFetching}
              onRetry={() => {
                focusField(formRef.current, "priority");
                void statuses.refetch();
              }}
              onClear={() => {
                focusField(formRef.current, "priority");
                edit({ statusId: null });
              }}
            />
          )}
          {unverifiedAssignee && (
            <PropertyRecovery
              property="assignee"
              failed={members.isError || members.data?.saved === true}
              fetching={members.isFetching}
              onRetry={() => {
                focusField(formRef.current, "priority");
                void members.refetch();
              }}
              onClear={() => {
                focusField(formRef.current, "priority");
                edit({ assigneeId: null });
              }}
            />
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
            <Button
              type="submit"
              variant="primary"
              disabled={create.isPending || hasUnverifiedProperties}
            >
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
  members,
  ...props
}: {
  project: Project;
  members: readonly ProjectMember[];
  draft: ComposeDraft;
  error: string | undefined;
  edit: Edit;
  onSubmit: () => void;
}) {
  return (
    <DescriptionEditor
      mentions={useProjectMentionSource(project, members)}
      {...props}
    />
  );
}

function DescriptionEditor({
  mentions,
  draft,
  error,
  edit,
  onSubmit,
}: {
  mentions: MentionSource;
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
  picker,
}: {
  statuses: readonly Status[];
  members: readonly ProjectMember[];
  draft: ComposeDraft;
  problems: ComposeProblems;
  edit: Edit;
  picker: PickerState;
}) {
  const fallback = defaultStatusOf(statuses);
  const status =
    draft.statusId === null
      ? fallback
      : statuses.find((each) => each.id === draft.statusId);
  const statusValue =
    status?.name ?? (draft.statusId === null ? "Default" : "Unverified");
  const active = members.filter(({ actor }) => actor.deactivatedAt === null);
  const assignee = active.find(({ actor }) => actor.id === draft.assigneeId)
    ?.actor.displayName;
  const assigneeValue =
    assignee ?? (draft.assigneeId === null ? "No assignee" : "Unverified");
  return (
    <div className="flex min-w-0 flex-wrap items-start gap-2">
      <PropertyChip
        field="statusId"
        picker={picker}
        label="Status"
        value={statusValue}
        icon={<StatusDot status={status ?? undefined} />}
        disabled={statuses.length === 0}
        error={problems.statusId}
      >
        <MenuItem onSelect={() => edit({ statusId: null })}>
          <StatusDot status={fallback ?? undefined} />
          <span className="min-w-0 wrap-anywhere">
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
              <span className="min-w-0 wrap-anywhere">{choice.name}</span>
            </MenuItem>
          ))}
      </PropertyChip>
      <PropertyChip
        field="priority"
        picker={picker}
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
        picker={picker}
        label="Assignee"
        value={assigneeValue}
        text={draft.assigneeId === null ? "Assignee" : assigneeValue}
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
        disabled={active.length === 0}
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
            <span className="min-w-0 wrap-anywhere">{actor.displayName}</span>
          </MenuItem>
        ))}
      </PropertyChip>
    </div>
  );
}

function PropertyRecovery({
  property,
  failed,
  fetching,
  onRetry,
  onClear,
}: {
  property: "status" | "assignee";
  failed: boolean;
  fetching: boolean;
  onRetry: () => void;
  onClear: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p
        role="status"
        className={
          failed && !fetching ? "text-xs text-danger" : "text-xs text-ink-muted"
        }
      >
        {failed && !fetching
          ? `Could not verify the saved ${property}.`
          : `Checking the saved ${property}…`}
      </p>
      <Button
        aria-label={`Retry ${property} lookup`}
        disabled={fetching}
        onClick={onRetry}
      >
        Retry
      </Button>
      <Button aria-label={`Clear saved ${property}`} onClick={onClear}>
        Clear
      </Button>
    </div>
  );
}

function PropertyChip({
  field,
  picker,
  label,
  value,
  text = value,
  icon,
  disabled,
  error,
  children,
}: {
  field: PropertyField;
  picker: PickerState;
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
      <Menu
        open={picker.openField === field}
        onOpenChange={(open) => picker.onChange(open ? field : null)}
      >
        <MenuTrigger
          disabled={picker.pending || (disabled && error === undefined)}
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
          onCloseAutoFocus={picker.onCloseAutoFocus}
          className="max-w-(--radix-dropdown-menu-content-available-width) [&_[role=menuitem]]:h-auto [&_[role=menuitem]]:min-h-8 [&_[role=menuitem]]:py-1.5"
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
