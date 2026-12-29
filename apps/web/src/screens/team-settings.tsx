import {
  type ActorId,
  createLabelGroupRoute,
  createLabelRoute,
  createProjectChatIntegrationRoute,
  createStatusRoute,
  createTemplateRoute,
  defaultStatusColors,
  deleteLabelRoute,
  deleteStatusRoute,
  deleteTemplateRoute,
  type Project,
  type ProjectId,
  type ProjectRole,
  type Status,
  StatusType,
  setProjectMemberRoute,
  type TaskTemplate,
  TemplateFields,
  teamDescriptionLimit,
  type UpdateProject,
  updateLabelRoute,
  updateProjectRoute,
  updateStatusRoute,
  updateTemplateRoute,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import type { QueryClient } from "@tanstack/react-query";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  actorsQuery,
  api,
  joinableTeamsQuery,
  labelGroupsQuery,
  labelsQuery,
  managesProject,
  membersQuery,
  meQuery,
  projectById,
  projectChatIntegrationsQuery,
  projectsQuery,
  removeMember,
  statusesQuery,
  templatesQuery,
  webhooksQuery,
} from "../api.ts";
import { fieldErrors, textOf } from "../forms.ts";
import { focusPageHeading, useComposeProject } from "../shell/command-host.tsx";
import { composing } from "../shell-keys.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmRevoke } from "../ui/confirm-revoke.tsx";
import { Dialog, DialogContent, DialogTrigger } from "../ui/dialog.tsx";
import { SelectField } from "../ui/fields.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { TextField } from "../ui/text-field.tsx";
import { ChatChannels } from "./chat-channels.tsx";
import { DeleteTeam } from "./delete-team.tsx";
import { NotFound } from "./not-found.tsx";
import { AssignedOpenTasks, TeamAccess } from "./team-access.tsx";
import { TeamWebhooks } from "./webhooks.tsx";

export async function loadProjectSettings(
  queryClient: QueryClient,
  project: Project,
): Promise<void> {
  const me = await queryClient.ensureQueryData(meQuery);
  await Promise.all([
    queryClient.ensureQueryData(membersQuery(project.key)),
    queryClient.ensureQueryData(statusesQuery(project.key)),
    queryClient.ensureQueryData(labelGroupsQuery(project.key)),
    queryClient.ensureQueryData(labelsQuery(project.key)),
    queryClient.ensureQueryData(templatesQuery(project.key)),
    queryClient.ensureQueryData(actorsQuery),
    managesProject(project, me)
      ? queryClient.ensureQueryData(projectChatIntegrationsQuery(project.key))
      : null,
    managesProject(project, me)
      ? queryClient.ensureQueryData(webhooksQuery)
      : null,
  ]);
}

export function ProjectSettingsScreen({
  projectId,
}: {
  projectId: ProjectId | null;
}) {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const { data: me } = useSuspenseQuery(meQuery);
  const project =
    projectId === null ? undefined : projectById(projects, projectId);
  useComposeProject(project?.id);
  if (!project) return <NotFound />;
  return (
    <div
      key={project.id}
      className="mx-auto grid max-w-3xl grid-cols-1 gap-10 px-6 py-8"
    >
      <header>
        <Link
          to="/teams/$key"
          params={{ key: project.key }}
          className="font-mono text-xs text-ink-muted hover:text-ink"
        >
          {project.key} · {project.name}
        </Link>
        <h1 className="mt-1 text-xl font-semibold tracking-tight">Settings</h1>
      </header>
      {managesProject(project, me) ? (
        <>
          <SectionLinks projectKey={project.key} />
          {sections.map(({ id, Content }) => (
            <div key={id} id={id} className="scroll-mt-16">
              <Content project={project} />
            </div>
          ))}
        </>
      ) : (
        <p role="alert" className="text-ink-muted">
          Only team owners and workspace admins manage this team's settings.
        </p>
      )}
    </div>
  );
}

const sections = [
  { id: "name-and-key", title: "Name and key", Content: NameAndKey },
  { id: "members", title: "Members", Content: Members },
  { id: "access", title: "Access", Content: TeamAccess },
  { id: "statuses", title: "Statuses", Content: Statuses },
  {
    id: "pull-requests",
    title: "Pull requests",
    Content: PullRequestStatusFields,
  },
  { id: "templates", title: "Templates", Content: Templates },
  { id: "labels", title: "Labels", Content: Labels },
  { id: "chat-channels", title: "Chat channels", Content: TeamChatChannels },
  { id: "webhooks", title: "Webhooks", Content: TeamWebhooksSection },
  { id: "delete-team", title: "Delete team", Content: DeleteTeam },
];

function focusHeading(sectionId: string) {
  const heading = document.getElementById(sectionId)?.querySelector("h2");
  if (!heading) return;
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
}

function SectionLinks({ projectKey }: { projectKey: string }) {
  const { hash, href, state } = useLocation();
  const entry = state.__TSR_key ?? href;
  const followed = useRef(new Map<string, HTMLAnchorElement>());
  useEffect(() => {
    const link = followed.current.get(entry);
    if (link) link.focus({ preventScroll: true });
    else focusHeading(hash);
  }, [entry, hash]);
  return (
    <nav aria-label="Sections on this page" className="-mt-6">
      <ul className="flex flex-wrap gap-x-4">
        {sections.map(({ id, title }) => (
          <li key={id}>
            <Link
              to="/teams/$key/settings"
              params={{ key: projectKey }}
              hash={id}
              activeOptions={{ includeHash: true }}
              onClick={(event) => {
                followed.current.set(entry, event.currentTarget);
                if (id !== hash) return;
                document.getElementById(id)?.scrollIntoView();
                focusHeading(id);
              }}
              className="block py-1 text-[13px] text-ink-muted underline hover:text-ink"
            >
              {title}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function TeamChatChannels({ project }: { project: Project }) {
  return (
    <ChatChannels
      description="Resolay posts this team's new tasks, hand-offs, unblocked tasks, tasks whose sub-tasks are all resolved, and completed or canceled tasks to each channel."
      query={projectChatIntegrationsQuery(project.key)}
      create={(channel) =>
        api.request(createProjectChatIntegrationRoute, {
          params: { key: project.key },
          body: channel,
        })
      }
    />
  );
}

function TeamWebhooksSection({ project }: { project: Project }) {
  return <TeamWebhooks key={project.id} project={project} />;
}

function useSettingsWrite<Input>(
  project: Project,
  write: (input: Input) => Promise<unknown>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: write,
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["projects", project.key] }),
        queryClient.invalidateQueries({ queryKey: ["tasks"] }),
        queryClient.invalidateQueries({ queryKey: ["projects"], exact: true }),
        queryClient.invalidateQueries({ queryKey: ["joinable-teams"] }),
      ]),
  });
}

function NameAndKey({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const update = useMutation({
    mutationFn: (form: FormData) =>
      api.request(updateProjectRoute, {
        params: { key: project.key },
        body: {
          name: textOf(form, "name"),
          key: textOf(form, "key"),
          description: textOf(form, "description"),
        },
      }),
    onSuccess: async (updated) => {
      if (updated.key !== project.key) {
        await navigate({
          to: "/teams/$key/settings",
          params: { key: updated.key },
          replace: true,
        });
        queryClient.removeQueries({ queryKey: ["tasks"] });
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["projects"] }),
        queryClient.invalidateQueries(joinableTeamsQuery),
      ]);
    },
  });
  const errors = fieldErrors(update.error);
  const keyTaken = isProblem(update.error, "project-key-taken");
  return (
    <Section title="Name and key">
      <p className="-mt-2 text-[13px] text-ink-muted">
        Changing the key changes the identifier of every task in this team, such
        as {project.key}-12 to NEW-12. Old identifiers and links keep working.
      </p>
      <form
        key={project.key}
        className="grid grid-cols-1 items-start md:grid-cols-[minmax(0,1fr)_12rem] gap-x-2 gap-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          update.mutate(new FormData(event.currentTarget));
        }}
      >
        <TextField
          label="Name"
          name="name"
          required
          maxLength={100}
          autoComplete="off"
          defaultValue={project.name}
          error={errors.get("/name")}
        />
        <TextField
          label="Key"
          name="key"
          required
          maxLength={10}
          size={10}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          defaultValue={project.key}
          error={
            keyTaken
              ? "Another team uses this key or used it before."
              : errors.get("/key")
          }
        />
        <div className="min-w-0 md:col-span-2">
          <TextField
            label="Description (optional)"
            name="description"
            maxLength={teamDescriptionLimit}
            defaultValue={project.description ?? ""}
            error={errors.get("/description")}
          />
        </div>
        <div className="md:col-span-2">
          <Button type="submit" variant="primary" disabled={update.isPending}>
            Save
          </Button>
        </div>
        <div className="md:col-span-2">
          <ErrorAlert error={keyTaken ? null : update.error} />
        </div>
      </form>
    </Section>
  );
}

export const roleLabels: Record<ProjectRole, string> = {
  admin: "Team owner",
  member: "Member",
};

const workspaceRoleLabels = {
  owner: "Workspace owner",
  admin: "Workspace admin",
};

function Members({ project }: { project: Project }) {
  const { data: members } = useSuspenseQuery(membersQuery(project.key));
  const { data: actors } = useSuspenseQuery(actorsQuery);
  const key = project.key;
  const setRole = useSettingsWrite(
    project,
    ({ actorId, role }: { actorId: ActorId; role: ProjectRole }) =>
      api.request(setProjectMemberRoute, {
        params: { key, actorId },
        body: { role },
      }),
  );
  const memberIds = new Set(members.map(({ actor }) => actor.id));
  const candidates = actors.filter((actor) => !memberIds.has(actor.id));
  return (
    <Section title="Members">
      <ul className={rows}>
        {members.map(({ actor, role, workspaceRole }) => (
          <li key={actor.id} className={row}>
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0 truncate">
                {actor.displayName}{" "}
                <span className="text-ink-muted">@{actor.handle}</span>
              </span>
              {workspaceRole === "owner" || workspaceRole === "admin" ? (
                <span className="whitespace-nowrap rounded border border-line px-1.5 text-[11px] text-ink-muted">
                  {workspaceRoleLabels[workspaceRole]}
                </span>
              ) : null}
            </span>
            <select
              aria-label={`Role of ${actor.displayName}`}
              value={role}
              onChange={(event) =>
                setRole.mutate({
                  actorId: actor.id,
                  role: event.currentTarget.value as ProjectRole,
                })
              }
              className="h-8 rounded-md border border-field-boundary bg-surface px-2"
            >
              {Object.entries(roleLabels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <ConfirmRemoval
              project={project}
              sectionId="members"
              action="Remove"
              actionLabel={`Remove ${actor.displayName}`}
              title={`Remove ${actor.displayName} from ${project.name}?`}
              description={`Tasks delegated to them in this team return to their assignees, and tasks assigned to them stay assigned.${project.visibility === "private" && workspaceRole !== "owner" ? " They can no longer see its tasks." : ""}`}
              write={() => removeMember(key, actor.id)}
            >
              {project.visibility === "private" ? (
                <AssignedOpenTasks project={project} assignee={actor} />
              ) : null}
            </ConfirmRemoval>
          </li>
        ))}
      </ul>
      {project.visibility === "private" ? (
        <p className="text-[13px] text-ink-muted">
          Workspace owners can view this team.
        </p>
      ) : null}
      <ErrorAlert error={setRole.error} />
      <AddMember project={project} candidates={candidates} />
    </Section>
  );
}

function AddMember({
  project,
  candidates,
}: {
  project: Project;
  candidates: { id: ActorId; displayName: string; handle: string }[];
}) {
  const add = useSettingsWrite(project, (form: FormData) => {
    const actorId = candidates.find(
      (actor) => actor.id === textOf(form, "actorId"),
    )?.id;
    if (actorId === undefined) throw new Error("Choose someone to add.");
    return api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId },
      body: { role: textOf(form, "role") === "admin" ? "admin" : "member" },
    });
  });
  if (candidates.length === 0) {
    return (
      <p className="text-[13px] text-ink-muted">
        Everyone in the workspace is a member.
      </p>
    );
  }
  return (
    <form
      className="grid grid-cols-1 items-end md:grid-cols-[minmax(0,1fr)_10rem_auto] gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        add.mutate(new FormData(event.currentTarget));
      }}
    >
      <SelectField label="Add member" name="actorId" required defaultValue="">
        <option value="" disabled>
          Choose someone
        </option>
        {candidates.map((actor) => (
          <option key={actor.id} value={actor.id}>
            {actor.displayName} (@{actor.handle})
          </option>
        ))}
      </SelectField>
      <SelectField label="Role" name="role" defaultValue="member">
        {Object.entries(roleLabels).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </SelectField>
      <Button type="submit" variant="primary" disabled={add.isPending}>
        Add
      </Button>
      <div className="md:col-span-3">
        <ErrorAlert error={add.error} />
      </div>
    </form>
  );
}

const nameCell = "min-w-0 flex-1 max-md:basis-[calc(100%-2rem)] md:min-w-40";

function NameInPlace({
  project,
  name,
  write,
}: {
  project: Project;
  name: string;
  write: (name: string) => Promise<unknown>;
}) {
  const [started, setStarted] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const messageId = useId();
  const rename = useSettingsWrite(project, write);
  const close = () => {
    const focused = document.activeElement === field.current;
    rename.reset();
    flushSync(() => setStarted(null));
    if (focused) trigger.current?.focus();
  };
  const save = (again: boolean) => {
    const text = field.current?.value.trim();
    if (rename.isPending) return;
    if (!text || text === name || text === started) close();
    else if (again || text !== rename.variables)
      rename.mutate(text, {
        onSuccess: () =>
          field.current?.value.trim() === text ? close() : setStarted(text),
      });
  };
  if (started === null)
    return (
      <span className={`flex ${nameCell}`}>
        <button
          ref={trigger}
          type="button"
          aria-label={`Rename ${name}`}
          className="-mx-2 min-h-8 min-w-0 cursor-text truncate rounded-md px-2 text-left hover:bg-hover"
          onClick={() => {
            flushSync(() => setStarted(name));
            field.current?.select();
          }}
        >
          {name}
        </button>
      </span>
    );
  return (
    <span className={`grid gap-1.5 ${nameCell}`}>
      <input
        ref={field}
        aria-label={`Name of ${name}`}
        aria-busy={rename.isPending}
        aria-invalid={rename.isError}
        aria-describedby={rename.isError ? messageId : undefined}
        maxLength={50}
        autoComplete="off"
        defaultValue={started}
        className="-mx-2 h-8 min-w-0 rounded-md border border-field-boundary bg-surface px-2 aria-invalid:border-danger"
        onBlur={() => save(false)}
        onKeyDown={(event) => {
          if (composing(event.nativeEvent)) return;
          if (event.key !== "Enter" && event.key !== "Escape") return;
          event.preventDefault();
          if (event.key === "Enter") save(true);
          else if (!rename.isPending) close();
        }}
      />
      <span id={messageId}>
        <ErrorAlert error={rename.error} />
      </span>
    </span>
  );
}

const statusTypeLabels: Record<StatusType, string> = {
  triage: "Triage",
  backlog: "Backlog",
  unstarted: "Unstarted",
  started: "Started",
  completed: "Completed",
  canceled: "Canceled",
};

function Statuses({ project }: { project: Project }) {
  const { data: unsorted } = useSuspenseQuery(statusesQuery(project.key));
  const statuses = [...unsorted].sort((a, b) => a.position - b.position);
  const move = useSettingsWrite(
    project,
    ({ status, position }: { status: Status; position: number }) =>
      api.request(updateStatusRoute, {
        params: { id: status.id },
        body: { position },
      }),
  );
  const create = useSettingsWrite(project, (form: FormData) =>
    api.request(createStatusRoute, {
      params: { key: project.key },
      body: {
        name: textOf(form, "name"),
        type: StatusType.parse(textOf(form, "type")),
        color: textOf(form, "color"),
      },
    }),
  );
  const errors = fieldErrors(create.error);
  const [newType, setNewType] = useState<StatusType>("started");
  const [pickedColor, setPickedColor] = useState<string | null>(null);
  return (
    <Section title="Statuses">
      <ul className={rows}>
        {statuses.map((status, index) => (
          <li key={status.id} className={`${row} max-md:flex-wrap`}>
            <StatusDot status={status} />
            <NameInPlace
              project={project}
              name={status.name}
              write={(name) =>
                api.request(updateStatusRoute, {
                  params: { id: status.id },
                  body: { name },
                })
              }
            />
            <span className="mr-auto text-xs text-ink-muted">
              {statusTypeLabels[status.type]}
            </span>
            <Button
              variant="ghost"
              aria-label={`Move ${status.name} up`}
              disabled={index === 0}
              onClick={() => move.mutate({ status, position: index - 1 })}
            >
              ↑
            </Button>
            <Button
              variant="ghost"
              aria-label={`Move ${status.name} down`}
              disabled={index === statuses.length - 1}
              onClick={() => move.mutate({ status, position: index + 1 })}
            >
              ↓
            </Button>
            <DeleteStatus project={project} status={status} others={statuses} />
          </li>
        ))}
      </ul>
      <ErrorAlert error={move.error} />
      <form
        className="grid grid-cols-1 items-end md:grid-cols-[minmax(0,1fr)_9rem_4rem_auto] gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          create.mutate(new FormData(form), {
            onSuccess: () => {
              form.reset();
              setNewType("started");
              setPickedColor(null);
            },
          });
        }}
      >
        <TextField
          label="New status"
          name="name"
          required
          maxLength={50}
          autoComplete="off"
          error={errors.get("/name")}
        />
        <SelectField
          label="Type"
          name="type"
          value={newType}
          onChange={(event) => setNewType(StatusType.parse(event.target.value))}
        >
          {StatusType.options.map((type) => (
            <option key={type} value={type}>
              {statusTypeLabels[type]}
            </option>
          ))}
        </SelectField>
        <TextField
          label="Color"
          name="color"
          type="color"
          value={pickedColor ?? defaultStatusColors[newType]}
          onChange={(event) => setPickedColor(event.target.value)}
          className="h-9 w-full rounded-md border border-field-boundary bg-surface px-1"
        />
        <Button type="submit" variant="primary" disabled={create.isPending}>
          Add
        </Button>
        <div className="md:col-span-4">
          <ErrorAlert error={create.error} />
        </div>
      </form>
    </Section>
  );
}

const stages = [
  ["draft", "Draft"],
  ["opened", "Opened"],
  ["review", "In review"],
  ["merged", "Merged"],
] as const;

function PullRequestStatusFields({ project }: { project: Project }) {
  const help = useId();
  const { data: unsorted } = useSuspenseQuery(statusesQuery(project.key));
  const statuses = [...unsorted].sort((a, b) => a.position - b.position);
  const configured = project.pullRequestStatuses;
  const fallbackLabel = (
    stage: string,
    id: Status["id"] | null | undefined,
  ) => {
    const status = statuses.find((status) => status.id === id);
    return status ? `Use ${stage} status (${status.name})` : "No change";
  };
  const defaults = {
    draft: "No change",
    opened: fallbackLabel("Draft", configured?.draft),
    review: fallbackLabel(
      configured?.opened ? "Opened" : "Draft",
      configured?.opened ?? configured?.draft,
    ),
    merged: "No change",
  };
  const save = useSettingsWrite(project, (body: UpdateProject) =>
    api.request(updateProjectRoute, {
      params: { key: project.key },
      body,
    }),
  );
  return (
    <Section title="Pull requests">
      <p className="-mt-2 text-[13px] text-ink-muted">
        When the server is connected to GitHub, a task moves forward to these
        statuses as its linked pull requests progress. It never moves back.
      </p>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {stages.map(([stage, label]) => (
          <SelectField
            key={stage}
            label={label}
            value={configured?.[stage] ?? ""}
            onChange={({ target }) => {
              const chosen = statuses.find(({ id }) => id === target.value);
              save.mutate({
                pullRequestStatuses: { [stage]: chosen?.id ?? null },
              });
            }}
          >
            <option value="">{defaults[stage]}</option>
            {statuses.map((status) => (
              <option key={status.id} value={status.id}>
                {status.name}
              </option>
            ))}
          </SelectField>
        ))}
        {project.mergedDefaultOnly !== undefined && (
          <div className="text-[13px] md:col-start-2">
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-1 shrink-0"
                aria-describedby={help}
                checked={project.mergedDefaultOnly}
                onChange={({ target }) =>
                  save.mutate({ mergedDefaultOnly: target.checked })
                }
              />
              Only merges into the default branch
            </label>
            <p id={help} className="mt-1 pl-5 text-ink-muted">
              Keep the current status if any closing pull request merged into
              another branch or its target is unknown.
            </p>
          </div>
        )}
      </div>
      <ErrorAlert error={save.error} />
    </Section>
  );
}

function ConfirmRemoval({
  project,
  sectionId,
  write,
  ...dialog
}: {
  project: Project;
  sectionId: string;
  write: () => Promise<unknown>;
  action: string;
  actionLabel: string;
  title: string;
  description: string;
  children?: ReactNode;
}) {
  const [confirming, setConfirming] = useState(false);
  const remove = useSettingsWrite(project, write);
  return (
    <ConfirmRevoke
      {...dialog}
      confirming={confirming}
      setConfirming={setConfirming}
      revoke={remove}
      onRevoke={() =>
        void remove.mutateAsync(undefined).then(
          () => {
            setConfirming(false);
            setTimeout(() => {
              if (document.getElementById(sectionId)) focusHeading(sectionId);
              else focusPageHeading();
            });
          },
          () => {},
        )
      }
    />
  );
}

function DeleteStatus({
  project,
  status,
  others,
}: {
  project: Project;
  status: Status;
  others: Status[];
}) {
  const [open, setOpen] = useState(false);
  const remove = useSettingsWrite(project, (form: FormData) => {
    const moveTo = others.find((each) => each.id === textOf(form, "moveTo"));
    if (moveTo === undefined) throw new Error("Choose a status for its tasks.");
    return api.request(deleteStatusRoute, {
      params: { id: status.id },
      query: { moveTo: moveTo.id },
    });
  });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" aria-label={`Delete ${status.name}`}>
          Delete
        </Button>
      </DialogTrigger>
      {open ? (
        <DialogContent
          title={`Delete ${status.name}`}
          description="Its tasks move to the status you choose."
        >
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              remove.mutate(new FormData(event.currentTarget), {
                onSuccess: () => setOpen(false),
              });
            }}
          >
            <SelectField label="Move tasks to" name="moveTo" required>
              {others
                .filter((each) => each.id !== status.id)
                .map((each) => (
                  <option key={each.id} value={each.id}>
                    {each.name}
                  </option>
                ))}
            </SelectField>
            <ErrorAlert error={remove.error} />
            <Button type="submit" variant="primary" disabled={remove.isPending}>
              Delete status
            </Button>
          </form>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function Labels({ project }: { project: Project }) {
  const { data: groups } = useSuspenseQuery(labelGroupsQuery(project.key));
  const { data: labels } = useSuspenseQuery(labelsQuery(project.key));
  const { data: me } = useSuspenseQuery(meQuery);
  const groupName = new Map(groups.map((group) => [group.id, group.name]));
  const createGroup = useSettingsWrite(project, (form: FormData) =>
    api.request(createLabelGroupRoute, {
      body: { name: textOf(form, "name"), projectId: project.id },
    }),
  );
  const createLabel = useSettingsWrite(project, (form: FormData) => {
    const groupId = groups.find(
      (group) => group.id === textOf(form, "groupId"),
    )?.id;
    return api.request(createLabelRoute, {
      body: {
        name: textOf(form, "name"),
        color: textOf(form, "color"),
        groupId: groupId ?? null,
        projectId: project.id,
      },
    });
  });
  return (
    <Section title="Labels">
      <p className="-mt-2 text-[13px] text-ink-muted">
        A task carries at most one label from each group.
      </p>
      {labels.length === 0 ? null : (
        <ul className={rows}>
          {labels.map((label) => (
            <li key={label.id} className={`${row} max-md:flex-wrap`}>
              <span
                aria-hidden
                className="size-2.5 rounded-full"
                style={{ backgroundColor: label.color }}
              />
              {label.projectId !== null || me.role === "admin" ? (
                <NameInPlace
                  project={project}
                  name={label.name}
                  write={(name) =>
                    api.request(updateLabelRoute, {
                      params: { id: label.id },
                      body: { name },
                    })
                  }
                />
              ) : (
                <span className={nameCell}>{label.name}</span>
              )}
              <span className="mr-auto truncate text-xs text-ink-muted">
                {label.groupId === null
                  ? "No group"
                  : groupName.get(label.groupId)}
              </span>
              {label.projectId === null ? (
                <span className="text-xs text-ink-muted">Workspace</span>
              ) : (
                <ConfirmRemoval
                  project={project}
                  sectionId="labels"
                  action="Delete"
                  actionLabel={`Delete label ${label.name}`}
                  title={`Delete label ${label.name}?`}
                  description="Every task that has this label loses it, archived tasks too."
                  write={() =>
                    api.request(deleteLabelRoute, { params: { id: label.id } })
                  }
                />
              )}
            </li>
          ))}
        </ul>
      )}
      <form
        className="grid grid-cols-1 items-end md:grid-cols-[minmax(0,1fr)_9rem_4rem_auto] gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          createLabel.mutate(new FormData(form), {
            onSuccess: () => form.reset(),
          });
        }}
      >
        <TextField
          label="New label"
          name="name"
          required
          maxLength={50}
          autoComplete="off"
        />
        <SelectField label="Group" name="groupId" defaultValue="">
          <option value="">No group</option>
          {groups.map((group) => (
            <option key={group.id} value={group.id}>
              {group.name}
            </option>
          ))}
        </SelectField>
        <TextField
          label="Label color"
          name="color"
          type="color"
          defaultValue="#5e6ad2"
          className="h-9 w-full rounded-md border border-field-boundary bg-surface px-1"
        />
        <Button
          type="submit"
          variant="primary"
          disabled={createLabel.isPending}
        >
          Add
        </Button>
        <div className="md:col-span-4">
          <ErrorAlert error={createLabel.error} />
        </div>
      </form>
      <form
        className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          createGroup.mutate(new FormData(form), {
            onSuccess: () => form.reset(),
          });
        }}
      >
        <TextField
          label="New label group"
          name="name"
          required
          maxLength={50}
          autoComplete="off"
        />
        <Button type="submit" disabled={createGroup.isPending}>
          Add group
        </Button>
        <div className="col-span-2">
          <ErrorAlert error={createGroup.error} />
        </div>
      </form>
    </Section>
  );
}

function Templates({ project }: { project: Project }) {
  const { data, refetch } = useSuspenseQuery(templatesQuery(project.key));
  const [editing, setEditing] = useState<TaskTemplate | null>();
  const opener = useRef<HTMLButtonElement>(null);
  const [confirming, setConfirming] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const [invalidName, setInvalidName] = useState(false);
  const save = useSettingsWrite(project, async (form: FormData | null) => {
    const body = form && TemplateFields.parse(Object.fromEntries(form));
    if (!editing && body)
      return api.request(createTemplateRoute, {
        body: { ...body, teamId: project.id },
      });
    if (!editing) return;
    const params = { id: editing.id };
    const headers = { "if-match": `"${editing.version}"` };
    try {
      return body
        ? await api.request(updateTemplateRoute, { params, headers, body })
        : await api.request(deleteTemplateRoute, { params, headers });
    } catch (error) {
      if (!isProblem(error, "precondition-failed")) throw error;
      const current = (await refetch()).data?.find((t) => t.id === editing.id);
      if (!current) throw error;
      setEditing((previous) =>
        previous === editing
          ? { ...editing, version: current.version }
          : previous,
      );
      throw new Error(
        "The template changed. Save again to replace it or reopen to see the latest text.",
      );
    }
  });
  const close = () => {
    setInvalidName(false);
    setEditing(undefined);
    save.reset();
  };
  const dismiss = () => {
    if (save.isPending) return;
    const fields =
      formRef.current?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
        "input, textarea",
      ) ?? [];
    const changed = Array.from(fields).some(
      ({ value, defaultValue }) => value !== defaultValue,
    );
    if (!changed || window.confirm("Discard template changes?")) close();
  };
  const submit = (form: FormData | null) =>
    save.mutate(form, { onSuccess: close });
  function open(button: HTMLButtonElement, item: TaskTemplate | null) {
    opener.current = button;
    setEditing(item);
  }
  const field = (name: keyof typeof TemplateFields.shape) => ({
    name,
    readOnly: save.isPending,
    defaultValue: editing?.[name],
    maxLength: TemplateFields.shape[name].maxLength ?? undefined,
  });
  const disabled = save.isPending;
  return (
    <Section title="Templates">
      <ul className={rows}>
        {data.map((t) => (
          <li key={t.id} className={row}>
            <span className="mr-auto truncate">{t.name}</span>
            <Button
              variant="ghost"
              aria-label={`Edit ${t.name}`}
              onClick={(e) => open(e.currentTarget, t)}
            >
              Edit
            </Button>
          </li>
        ))}
        <li className={row}>
          <Button
            onClick={(e) => open(e.currentTarget, null)}
            disabled={data.length >= 50}
          >
            New
          </Button>
          {data.length >= 50 &&
            "This team has reached the limit of 50 templates."}
        </li>
      </ul>
      <Dialog open={editing !== undefined} onOpenChange={dismiss}>
        <DialogContent
          title={editing ? "Edit template" : "New template"}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const button = opener.current;
            if (button?.isConnected && !button.disabled) button.focus();
            else focusHeading("templates");
          }}
        >
          <form
            ref={formRef}
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              if (!textOf(form, "name").trim()) return setInvalidName(true);
              submit(form);
            }}
          >
            <TextField
              label="Name"
              required
              {...field("name")}
              onInput={() => setInvalidName(false)}
              error={invalidName ? "Enter a name." : undefined}
            />
            <TextField label="Title" {...field("title")} />
            <label className="grid gap-1.5 text-[13px] font-medium">
              Description
              <textarea
                className="min-h-32 rounded-md border border-field-boundary bg-surface p-2 text-sm font-normal"
                {...field("description")}
              />
            </label>
            <ErrorAlert error={save.error} />
            <div className="flex justify-end gap-2">
              {editing && (
                <ConfirmRevoke
                  confirming={confirming}
                  setConfirming={setConfirming}
                  revoke={save}
                  onRevoke={() => {
                    setConfirming(false);
                    submit(null);
                  }}
                  action="Delete"
                  actionLabel={`Delete ${editing.name}`}
                  title={`Delete ${editing.name}?`}
                  description="Tasks created from this template will stay as they are."
                />
              )}
              <Button onClick={dismiss} disabled={disabled}>
                Cancel
              </Button>
              <Button type="submit" disabled={disabled} variant="primary">
                Save
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </Section>
  );
}
