import {
  type ActorId,
  type ActorSummary,
  type DisabledReason,
  type Project,
  setProjectMemberRoute,
  type TeamVisibility,
  updateProjectRoute,
} from "@resolay/schema";
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import {
  actorsQuery,
  api,
  membersQuery,
  meQuery,
  openTasksQuery,
  outcomesQuery,
  projectChatIntegrationsQuery,
  webhooksQuery,
} from "../api.ts";
import { useActorNames } from "../names.ts";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
} from "../ui/dialog.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { visibilities } from "../ui/team-visibility.tsx";
import { webhookStatusOf } from "../webhooks.ts";
import { targetNames } from "./chat-channels.tsx";

const readAgain = { refetchOnMount: "always" } as const;

type Read = {
  error: Error | null;
  isFetchedAfterMount: boolean;
  refetch: () => Promise<unknown>;
};

type DialogProps = {
  project: Project;
  change: { error: Error | null; isPending: boolean; mutate: () => void };
};

function useTeamWrite<Input>(write: (input: Input) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: write,
    onSuccess: () =>
      Promise.all(
        ["projects", "tasks", "outcomes", "joinable-teams"].map((key) =>
          queryClient.invalidateQueries({ queryKey: [key] }),
        ),
      ),
  });
}

export function TeamAccess({ project }: { project: Project }) {
  const [target, setTarget] = useState<TeamVisibility | null>(null);
  const update = useTeamWrite((visibility: TeamVisibility) =>
    api.request(updateProjectRoute, {
      params: { key: project.key },
      body: { visibility },
    }),
  );
  const { label, hint } = visibilities[project.visibility];
  const next = project.visibility === "public" ? "private" : "public";
  const Content = target === "public" ? OpenTeam : CloseTeam;
  return (
    <Section title="Access">
      <p className="text-[13px] text-ink-muted">
        <span className="font-medium text-ink">{label}.</span> {hint}
      </p>
      <Dialog
        open={target !== null}
        onOpenChange={(opened) => {
          if (update.isPending) return;
          setTarget(opened ? next : null);
          if (!opened) update.reset();
        }}
      >
        <DialogTrigger asChild>
          <Button className="justify-self-start">Make {next}</Button>
        </DialogTrigger>
        {target === null ? null : (
          <Content
            project={project}
            change={{
              ...update,
              mutate: () =>
                update.mutate(target, { onSuccess: () => setTarget(null) }),
            }}
          />
        )}
      </Dialog>
    </Section>
  );
}

function Confirmation({
  action,
  reads,
  change,
  busy = false,
  children,
}: Pick<DialogProps, "change"> & {
  action: string;
  reads: readonly Read[];
  busy?: boolean;
  children: ReactNode;
}) {
  const failed = reads.filter(({ error }) => error !== null);
  const ready =
    failed.length === 0 &&
    reads.every(({ isFetchedAfterMount }) => isFetchedAfterMount);
  return (
    <>
      {failed[0] ? (
        <LoadError
          error={failed[0].error}
          onRetry={() => {
            for (const read of failed) void read.refetch();
          }}
        />
      ) : ready ? (
        children
      ) : (
        <LoadingRows />
      )}
      <ErrorAlert error={change.error} />
      <div className="flex justify-end gap-2">
        <DialogClose asChild>
          <Button variant="ghost" disabled={change.isPending}>
            Cancel
          </Button>
        </DialogClose>
        <Button
          variant="primary"
          disabled={!ready || busy || change.isPending}
          onClick={change.mutate}
        >
          {action}
        </Button>
      </div>
    </>
  );
}

function List({
  title,
  empty,
  children,
}: {
  title: string;
  empty: string;
  children: ReactNode[];
}) {
  return (
    <section aria-label={title} className="grid gap-1.5">
      <h3 className="text-[13px] font-medium">{title}</h3>
      {children.length === 0 ? (
        <p className="text-[13px] text-ink-muted">{empty}</p>
      ) : (
        <ul className={rows}>{children}</ul>
      )}
    </section>
  );
}

function OpenTeam({ project, change }: DialogProps) {
  const { data: me } = useSuspenseQuery(meQuery);
  const reads = useQueries({
    queries: [false, true].map((archived) => ({
      ...outcomesQuery(me.id, project.key, undefined, archived),
      ...readAgain,
    })),
  });
  return (
    <DialogContent
      title={`Make ${project.name} public?`}
      description="Everyone in the workspace can then read every task, comment and history entry of this team, older ones included, every shared view, and every project it takes part in."
    >
      <Confirmation action="Make public" reads={reads} change={change}>
        <List
          title="Projects everyone can then read"
          empty="This team takes part in no project."
        >
          {reads
            .flatMap(({ data }) => data ?? [])
            .map(({ id, name, archivedAt }) => (
              <li key={id} className={row}>
                <span className="min-w-0 break-words">{name}</span>
                {archivedAt === null ? null : (
                  <span className="text-ink-muted">Archived</span>
                )}
              </li>
            ))}
        </List>
      </Confirmation>
    </DialogContent>
  );
}

export function AssignedOpenTasks({
  project,
  assignee,
}: {
  project: Project;
  assignee: ActorSummary;
}) {
  const { data, error, isFetchedAfterMount } = useQuery({
    ...openTasksQuery(project.key),
    ...readAgain,
  });
  if (error && isFetchedAfterMount) return <ErrorAlert error={error} />;
  const count = data?.filter(
    ({ assigneeId }) => assigneeId === assignee.id,
  ).length;
  return (
    <p role="status" className="wrap-anywhere">
      {!isFetchedAfterMount ? (
        "Counting open tasks…"
      ) : !count ? (
        `No open tasks here are assigned to ${assignee.displayName}.`
      ) : (
        <>
          <Link
            to="/teams/$key"
            params={{ key: project.key }}
            search={{ assignee: assignee.id }}
            className="underline"
          >
            {count === 1 ? "1 open task" : `${count} open tasks`}
          </Link>{" "}
          here {count === 1 ? "is" : "are"} assigned to {assignee.displayName}.
        </>
      )}
    </p>
  );
}

function stateOf(reason: DisabledReason | null): string | null {
  return reason === null ? null : webhookStatusOf(reason).label;
}

function CloseTeam({ project, change }: DialogProps) {
  const { key } = project;
  const reads = useQueries({
    queries: [
      { ...membersQuery(key), ...readAgain },
      { ...actorsQuery, ...readAgain },
      { ...openTasksQuery(key), ...readAgain },
      { ...projectChatIntegrationsQuery(key), ...readAgain },
      { ...webhooksQuery, ...readAgain },
    ],
  });
  const [members, actors, tasks, channels, webhooks] = reads;
  const nameOf = useActorNames();
  const add = useTeamWrite((actorId: ActorId) =>
    api.request(setProjectMemberRoute, {
      params: { key, actorId },
      body: { role: "member" },
    }),
  );
  const memberIds = new Set(members.data?.map(({ actor }) => actor.id));
  const held = new Map<ActorId, number>();
  for (const { assigneeId, delegateId } of tasks.data ?? []) {
    for (const id of [assigneeId, delegateId]) {
      if (id !== null) held.set(id, (held.get(id) ?? 0) + 1);
    }
  }
  const outsiders = (actors.data ?? []).filter(
    ({ id, kind }) => kind === "human" && held.has(id) && !memberIds.has(id),
  );
  const readers = [
    ...(members.data ?? [])
      .filter(({ actor }) => actor.kind === "agent")
      .map(({ actor }) => ({
        id: actor.id,
        name: `Agent ${actor.displayName}`,
        setUpBy: actor.ownerId,
        state: actor.deactivatedAt === null ? null : "Suspended",
      })),
    ...(channels.data ?? []).map((channel) => ({
      id: channel.id,
      name: `${targetNames[channel.target]} channel ${channel.url}`,
      setUpBy: channel.createdById,
      state: stateOf(channel.disabledReason),
    })),
    ...(webhooks.data ?? [])
      .filter(
        ({ resource, teamId }) => resource === "team" && teamId === project.id,
      )
      .map((webhook) => ({
        id: webhook.id,
        name: `Webhook ${webhook.description || webhook.url}`,
        setUpBy: webhook.ownerId,
        state: stateOf(webhook.disabledReason),
      })),
  ];
  return (
    <DialogContent
      title={`Make ${project.name} private?`}
      description="Everyone who has not joined, except workspace owners, loses access at once. Tasks delegated to people who have not joined return to their assignees, and assigned tasks stay assigned."
    >
      <Confirmation
        action="Make private"
        reads={reads}
        change={change}
        busy={add.isPending}
      >
        <List
          title="People with open tasks who have not joined"
          empty="Everyone with an open task here has joined."
        >
          {outsiders.map(({ id, displayName, handle }) => (
            <li key={id} className={row}>
              <span className="min-w-0 flex-1 break-words">
                {displayName} <span className="text-ink-muted">@{handle}</span>
                <span className="block text-xs text-ink-muted">
                  {held.get(id) === 1
                    ? "1 open task"
                    : `${held.get(id)} open tasks`}
                </span>
              </span>
              <Button
                aria-label={`Add as member: ${displayName}`}
                disabled={add.isPending || change.isPending}
                onClick={() => add.mutate(id)}
              >
                Add as member
              </Button>
            </li>
          ))}
        </List>
        <p role="status" className="text-[13px] text-ink-muted empty:hidden">
          {add.isSuccess ? `${nameOf(add.variables)} is now a member.` : null}
        </p>
        <ErrorAlert error={add.error} />
        <List
          title="Agents, chat channels and webhooks that keep reading"
          empty="No agent, chat channel or webhook reads this team."
        >
          {readers.map(({ id, name, setUpBy, state }) => (
            <li key={id} className={row}>
              <span className="min-w-0 wrap-anywhere">
                {name}
                <span className="block text-xs text-ink-muted">
                  Set up by{" "}
                  {setUpBy === null ? "a former member" : nameOf(setUpBy)}
                  {state === null ? null : ` · ${state}`}
                </span>
              </span>
            </li>
          ))}
        </List>
      </Confirmation>
    </DialogContent>
  );
}
