import {
  type ActorId,
  InitiativeId,
  MilestoneId,
  type Outcome,
  type OutcomeId,
  RequiredWorkBucket,
  type RequiredWorkReviewReason,
  type RequiredWorkTask,
  type Task,
  type TaskId,
} from "@resolay/schema";
import { idempotencyKey, isProblem } from "@resolay/sdk";
import {
  infiniteQueryOptions,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useParams, useSearch } from "@tanstack/react-router";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  api,
  captureSession,
  meQuery,
  outcomeQuery,
  outcomeTasksQuery,
  projectsQuery,
  shouldRetry,
  statusesQuery,
  unconfirmed,
} from "../api.ts";
import { shortDay } from "../due.ts";
import {
  homeOf,
  keepPlanDraft,
  type PlanId,
  type PlanKind,
  type Planned,
  planKinds,
  planQuery,
  plansQuery,
} from "../initiatives.ts";
import { outcomeNotFound } from "../outcome-cache.ts";
import { problemMessage } from "../problem-message.ts";
import { useCommandHost } from "../shell/command-host.tsx";
import { ActorLink } from "../ui/actor-name.tsx";
import { Button } from "../ui/button.tsx";
import { Property } from "../ui/detail-properties.tsx";
import { Dialog, DialogContent, DialogTrigger } from "../ui/dialog.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { Markdown } from "../ui/markdown.tsx";
import { useWriteTrigger } from "../ui/menu.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { TaskRowLink } from "../ui/task-row-link.tsx";
import { useToday } from "../ui/when.tsx";
import { PlanDialog, refusal, TaskChoices } from "./initiative-create.tsx";
import { NotFound } from "./not-found.tsx";
import { Progress } from "./outcomes.tsx";

type Shown = Exclude<RequiredWorkBucket, "eligible">;
const shownBucket = RequiredWorkBucket.exclude(["eligible"]).catch("remaining");
const labels: Record<Shown, string> = {
  remaining: "Remaining",
  needsReview: "Needs review",
  completed: "Completed",
  canceled: "Canceled",
  required: "Required",
  initial: "Initial",
  added: "Added",
  excluded: "Excluded",
};
const summaries = [
  ["remaining", "needsReview", "completed", "canceled"],
  ["required", "initial", "added", "excluded"],
] as const;
export const InitiativeScreen = () => <PlanScreen kind="initiative" />;
export const MilestoneScreen = () => <PlanScreen kind="milestone" />;

function PlanScreen({ kind }: { kind: PlanKind }) {
  const { id } = useParams({ from: `/app/${kind}/$id` });
  const ids = kind === "initiative" ? InitiativeId : MilestoneId;
  const parsed = ids.safeParse(id);
  return parsed.success ? (
    <LoadedPlan key={parsed.data} kind={kind} id={parsed.data} />
  ) : (
    <NotFound />
  );
}

function LoadedPlan({ kind, id }: { kind: PlanKind; id: PlanId }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const today = useToday();
  const { data, error, refetch } = useQuery(planQuery(me.id, kind, id));
  const { data: home } = useQuery({
    ...outcomeQuery(me.id, (data && homeOf(data)) as OutcomeId),
    enabled: Boolean(data),
  });
  const [editing, setEditing] = useState(false);
  const writeTrigger = useWriteTrigger();
  useEffect(() => {
    if (outcomeNotFound(error)) keepPlanDraft(me.id, kind, id);
  }, [error, me.id, kind, id]);
  if (outcomeNotFound(error)) return <NotFound />;
  const again = () => void refetch();
  if (error && (isProblem(error) || !data))
    return <LoadError error={error} onRetry={again} />;
  if (data === undefined) return <LoadingRows />;
  if (data === null)
    return (
      <EmptyState
        title="Planning temporarily unavailable"
        heading
        action={<Button onClick={again}>Try again</Button>}
      />
    );
  const withdrawn = "withdrawn" in data && data.withdrawn;
  const editable = home && !home.archivedAt && !withdrawn;
  return (
    <div className="mx-auto grid max-w-4xl gap-6 px-6 py-8">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h1
          tabIndex={-1}
          className="min-w-0 wrap-anywhere text-2xl font-semibold"
        >
          {data.name}
        </h1>
        {home && (editable || editing) && (
          <Dialog open={editing} onOpenChange={setEditing}>
            <DialogTrigger asChild>
              <Button {...writeTrigger}>Edit</Button>
            </DialogTrigger>
            {editing && (
              <PlanDialog
                kind={kind}
                outcome={home}
                base={data}
                onClose={() => setEditing(false)}
              />
            )}
          </Dialog>
        )}
      </div>
      {"ownerId" in data && data.ownerNeedsReassignment && (
        <FormAlert>
          This initiative needs a new owner. The current one is no longer active
          in the teams of its project that you can see.
        </FormAlert>
      )}
      {withdrawn && (
        <FormAlert>
          This initiative is withdrawn. It can be changed again after it is
          reinstated through the API, the CLI or an agent.
        </FormAlert>
      )}
      <section aria-label="Properties" className="grid gap-2">
        {"ownerId" in data && (
          <Property label="Owner">
            <ActorLink id={data.ownerId} />
          </Property>
        )}
        <Property label="Target date">
          {shortDay(data.targetOn, today)}
        </Property>
        <Property label="Project">
          <Link
            to="/project/$id"
            params={{ id: homeOf(data) }}
            className="wrap-anywhere underline"
          >
            {home?.name ?? "Open project"}
          </Link>
        </Property>
      </section>
      {"goal" in data && (
        <section aria-labelledby="initiative-goal" className="min-w-0">
          <h2 id="initiative-goal" className="font-semibold">
            Goal
          </h2>
          <Markdown source={data.goal} />
        </section>
      )}
      <RemainingWork
        kind={kind}
        id={id}
        name={data.name}
        home={editable ? home : undefined}
      />
    </div>
  );
}

function AddTask({
  kind,
  id,
  home,
  onChoose,
}: {
  kind: PlanKind;
  id: PlanId;
  home: Outcome;
  onChoose: (task: Task) => void;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const teamIds = home.teams.map((team) => team.id);
  const tasks = useQuery(outcomeTasksQuery(me.id, home.id, teamIds));
  const required = useQuery({
    queryKey: [`${kind}s`, me.id, "required", id],
    queryFn: ({ signal }) =>
      api.requestAll(planKinds[kind].tasks, {
        params: { id },
        query: { bucket: "required", limit: 200 },
        signal,
      }),
    staleTime: 0,
    gcTime: 0,
  });
  const taken = new Set(required.data?.map((task) => task.id));
  return (
    <DialogContent title="Add task">
      <TaskChoices
        choices={
          required.data &&
          tasks.data?.filter(
            (task) => teamIds.includes(task.projectId) && !taken.has(task.id),
          )
        }
        retry={
          (tasks.isError && !tasks.data) || (required.isError && !required.data)
            ? () => void Promise.all([tasks.refetch(), required.refetch()])
            : undefined
        }
        empty={`The ${kind} already requires every task of its project.`}
      >
        {(task) => (
          <button
            key={task.id}
            type="button"
            className="min-h-8 min-w-0 rounded px-1.5 py-1 text-left wrap-anywhere hover:bg-hover any-pointer-coarse:min-h-11"
            onClick={() => onChoose(task)}
          >
            <span className="text-ink-muted">{task.identifier}</span>{" "}
            {task.title}
          </button>
        )}
      </TaskChoices>
    </DialogContent>
  );
}

type TaskChange = {
  task: Pick<Task, "id" | "identifier">;
  done: "Added" | "Excluded" | "Restored" | "Moved";
  from: number;
  target?: Pick<Planned, "id" | "name">;
  sent?: {
    params: { id: PlanId; taskId: TaskId };
    headers: { "idempotency-key": string; "if-match": string };
    body: {
      included: boolean;
      from?: { milestoneId: MilestoneId; etag: string } | undefined;
    };
  };
};

async function requestOf(
  kind: PlanKind,
  id: PlanId,
  { task, done, target }: TaskChange,
): Promise<NonNullable<TaskChange["sent"]>> {
  const params = { id: target?.id ?? id, taskId: task.id };
  const read = async (of: PlanId) => {
    const found = await api.request(planKinds[kind].task, {
      params: { id: of, taskId: task.id },
    });
    return found.etag;
  };
  const [tag, previous] = await Promise.all([
    read(params.id),
    target && read(id),
  ]);
  return {
    params,
    headers: { "idempotency-key": idempotencyKey(), "if-match": tag },
    body: {
      included: done !== "Excluded",
      from: previous
        ? { milestoneId: id as MilestoneId, etag: previous }
        : undefined,
    },
  };
}

const deniesWork = (error: unknown) =>
  isProblem(error) &&
  ([403, 404].includes(error.status) || error.slug === "planning-suspended");

const workQuery = (
  person: ActorId,
  kind: PlanKind,
  id: PlanId,
  bucket: Shown,
) =>
  infiniteQueryOptions({
    queryKey: [`${kind}s`, person, "work", id, bucket],
    queryFn: ({ client, pageParam, signal }) =>
      api
        .request(planKinds[kind].tasks, {
          params: { id },
          query: { bucket, cursor: pageParam },
          signal,
        })
        .catch((error: unknown) => {
          if (deniesWork(error))
            void client.invalidateQueries({
              queryKey: planQuery(person, kind, id).queryKey,
            });
          throw error;
        }),
    retry: (count, error) => !deniesWork(error) && shouldRetry(count, error),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: "always",
  });

function RemainingWork({
  kind,
  id,
  name,
  home,
}: {
  kind: PlanKind;
  id: PlanId;
  name: string;
  home: Outcome | undefined;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const client = useQueryClient();
  const { announce } = useCommandHost();
  const writeTrigger = useWriteTrigger();
  const [adding, setAdding] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const save = useMutation({
    mutationFn: async (change: TaskChange) => {
      change.sent ??= await requestOf(kind, id, change);
      return api.request(planKinds[kind].save, change.sent);
    },
    onMutate: () => captureSession(client),
    onSettled: async (_, error, change, session) => {
      if (!session?.isCurrent()) return;
      if (isProblem(error, "outcome-archived"))
        void client.invalidateQueries({ queryKey: ["outcomes", me.id] });
      await client.invalidateQueries({ queryKey: [`${kind}s`, me.id] });
      if (error) return;
      const to = change.target ? ` to ${change.target.name}` : "";
      announce(`${change.done} ${change.task.identifier}${to}.`, true);
    },
  });
  const [from, setFrom] = useState<{ row: number }>();
  useLayoutEffect(() => {
    if (!from || save.isPending || document.activeElement !== document.body)
      return;
    const links = document.querySelectorAll<HTMLElement>("[data-work-row]");
    (links[Math.min(from.row, links.length - 1)] ?? heading.current)?.focus();
  }, [from, save.isPending]);
  const send = (change: TaskChange) => {
    if (save.isPending) return;
    setFrom({ row: change.from });
    save.mutate(change);
  };
  const change = save.variables;
  const search = useSearch({ from: `/app/${kind}/$id` });
  const shown = shownBucket.parse(search.show);
  const options = workQuery(me.id, kind, id, shown);
  const list = useInfiniteQuery(options);
  const pages = list.data?.pages ?? [];
  const latest = pages.at(-1);
  const counted = JSON.stringify(latest?.counts);
  const moved = pages.some((page) => JSON.stringify(page.counts) !== counted);
  useEffect(() => {
    if (moved) void client.resetQueries({ queryKey: options.queryKey });
  });
  const { error, isFetchNextPageError } = list;
  const denied = deniesWork(error);
  const failure = error &&
    (denied || (!isFetchNextPageError && (isProblem(error) || !latest))) && (
      <LoadError error={error} onRetry={() => void list.refetch()} />
    );
  const [kept, keep] = useState(latest ?? null);
  const answer = denied || (error && !kept) ? null : (latest ?? kept);
  if (answer !== kept) keep(answer);
  if (!answer) return failure || <LoadingRows />;
  const tasks = pages.flatMap((page) => page.data);
  return (
    <>
      <Section title="Completion">
        {answer.completion === null ? (
          <p>No eligible active work</p>
        ) : (
          <Progress
            name={name}
            value={Math.min(
              answer.completion,
              answer.counts.remaining + answer.counts.needsReview ? 0.99 : 1,
            )}
            explanation={`${kind}-notice`}
          />
        )}
        {summaries.map((buckets, less) => (
          <ul
            key={buckets[0]}
            className={`flex flex-wrap gap-2 ${less ? "text-[13px] text-ink-muted" : ""}`}
          >
            {buckets.map((bucket) => (
              <li key={bucket}>
                <Link
                  to={`/${kind}/$id`}
                  params={{ id }}
                  search={{ show: bucket }}
                  resetScroll={false}
                  aria-current={bucket === shown || undefined}
                  className="flex gap-1.5 rounded-md border border-line px-2 py-1 hover:bg-hover aria-[current]:border-primary aria-[current]:bg-tint"
                >
                  {labels[bucket]}{" "}
                  <span className="font-semibold tabular-nums">
                    {answer.counts[bucket]}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        ))}
        <p id={`${kind}-notice`} className="text-[13px] text-ink-muted">
          {answer.notice}
        </p>
      </Section>
      <Section title={`Tasks: ${labels[shown]}`} headingRef={heading}>
        {home && (
          <Dialog open={adding} onOpenChange={setAdding}>
            <DialogTrigger asChild>
              <Button className="justify-self-start" {...writeTrigger}>
                Add task
              </Button>
            </DialogTrigger>
            {adding && (
              <AddTask
                kind={kind}
                id={id}
                home={home}
                onChoose={(task) => {
                  setAdding(false);
                  send({ task, done: "Added", from: 0 });
                }}
              />
            )}
          </Dialog>
        )}
        {save.error && change && (
          <FormAlert>
            {unconfirmed(save.error) &&
            !isProblem(save.error, "planning-suspended") ? (
              change.sent ? (
                <>
                  It’s unclear whether {change.task.identifier} was{" "}
                  {change.done.toLowerCase()}.{" "}
                  <Button onClick={() => send(change)}>Try again</Button>
                </>
              ) : (
                `${change.task.identifier} could not be read, so nothing was saved. Choose again.`
              )
            ) : isProblem(save.error, "precondition-failed") ||
              isProblem(save.error, "task-not-in-milestone") ? (
              `${change.task.identifier} changed meanwhile, so nothing was saved. Check it, then choose again.`
            ) : isProblem(save.error, "task-in-milestone") ? (
              `${change.task.identifier} is already in another milestone of this project, so nothing was saved.`
            ) : (
              (refusal(save.error, `task or the ${kind}`) ??
              problemMessage(save.error))
            )}
          </FormAlert>
        )}
        {failure ||
          (!latest || moved ? (
            <LoadingRows />
          ) : tasks.length === 0 ? (
            <p className="text-ink-muted">No tasks behind this number.</p>
          ) : (
            <WorkRows
              kind={kind}
              tasks={tasks}
              busy={save.isPending}
              change={
                home &&
                ((task, from) =>
                  send({
                    task,
                    done: task.included ? "Excluded" : "Restored",
                    from,
                  }))
              }
              move={
                home && kind === "milestone"
                  ? (task, from) => (
                      <MoveTask
                        id={id}
                        home={home.id}
                        task={task}
                        busy={save.isPending}
                        onChoose={(target) =>
                          send({ task, done: "Moved", target, from })
                        }
                      />
                    )
                  : undefined
              }
            />
          ))}
        {isFetchNextPageError && <ErrorAlert error={error} />}
        {list.hasNextPage && !failure && (
          <Button
            className="justify-self-start"
            aria-disabled={list.isFetching}
            onClick={async (event) => {
              const focused = document.activeElement === event.currentTarget;
              const row = tasks.length;
              const next = await list.fetchNextPage({ cancelRefetch: false });
              if (focused && !next.hasNextPage) setFrom({ row });
            }}
          >
            Load more
          </Button>
        )}
      </Section>
    </>
  );
}

function MoveTask({
  id,
  home,
  task,
  busy,
  onChoose,
}: {
  id: PlanId;
  home: OutcomeId;
  task: RequiredWorkTask;
  busy: boolean;
  onChoose: (target: NonNullable<TaskChange["target"]>) => void;
}) {
  const writeTrigger = useWriteTrigger();
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={(next) => setOpen(next && !busy)}>
      <DialogTrigger asChild>
        <Button
          className="shrink-0"
          aria-label={`Move to milestone: ${task.identifier}`}
          aria-disabled={busy || undefined}
          {...writeTrigger}
        >
          Move to milestone
        </Button>
      </DialogTrigger>
      {open && (
        <DialogContent title={`Move ${task.identifier} to milestone`}>
          <OtherMilestones
            id={id}
            home={home}
            onChoose={(target) => {
              setOpen(false);
              onChoose(target);
            }}
          />
        </DialogContent>
      )}
    </Dialog>
  );
}

function OtherMilestones({
  id,
  home,
  onChoose,
}: {
  id: PlanId;
  home: OutcomeId;
  onChoose: (target: NonNullable<TaskChange["target"]>) => void;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const list = useQuery(plansQuery(me.id, "milestone", home));
  if ((list.isError && !list.data) || list.data === null)
    return (
      <FormAlert>
        Milestones could not load.{" "}
        <Button onClick={() => void list.refetch()}>Try again</Button>
      </FormAlert>
    );
  if (!list.data) return <LoadingRows />;
  const others = list.data.rows.filter((other) => other.id !== id);
  if (!others.length)
    return (
      <p className="text-ink-muted">This project has no other milestone.</p>
    );
  return (
    <div className="grid max-h-60 overflow-y-auto">
      {others.map((other) => (
        <button
          key={other.id}
          type="button"
          className="min-h-8 min-w-0 rounded px-1.5 py-1 text-left wrap-anywhere hover:bg-hover any-pointer-coarse:min-h-11"
          onClick={() => onChoose(other)}
        >
          {other.name}
        </button>
      ))}
    </div>
  );
}

function WorkRows({
  kind,
  tasks,
  busy,
  change,
  move,
}: {
  kind: PlanKind;
  tasks: RequiredWorkTask[];
  busy: boolean;
  change: ((task: RequiredWorkTask, from: number) => void) | undefined;
  move: ((task: RequiredWorkTask, from: number) => ReactNode) | undefined;
}) {
  const reviewWords: Record<RequiredWorkReviewReason, string> = {
    outsideScope: `Outside the ${kind}’s project${kind === "initiative" ? "s" : ""}`,
    archivedUnfinished: "Archived before it was finished",
  };
  const { data: me } = useSuspenseQuery(meQuery);
  const writeTrigger = useWriteTrigger();
  const { data: teams } = useSuspenseQuery(projectsQuery);
  const statuses = useQueries({
    queries: teams
      .filter((team) => tasks.some((task) => task.teamId === team.id))
      .map((team) => statusesQuery(team.key)),
  }).flatMap((result) => result.data ?? []);
  const projects = useQueries({
    queries: [...new Set(tasks.flatMap((task) => task.outcomeId ?? []))].map(
      (outcomeId) => outcomeQuery(me.id, outcomeId),
    ),
  }).flatMap((result) => result.data ?? []);
  return (
    <ul className={move ? rows : `@container ${rows}`}>
      {tasks.map((task, index) => {
        const status = statuses.find(({ id }) => id === task.statusId);
        return (
          <li
            key={task.id}
            className={`${row} flex-wrap gap-y-1 @min-[44rem]:flex-nowrap`}
          >
            <div className="min-w-0 basis-full @min-[44rem]:basis-0 @min-[44rem]:grow">
              <TaskRowLink
                data-work-row
                identifier={task.identifier}
                className="flex gap-2"
              >
                <span className="shrink-0 font-mono text-xs text-ink-muted">
                  {task.identifier}
                </span>
                <span dir="auto" className="min-w-0 wrap-anywhere">
                  {task.title}
                </span>
              </TaskRowLink>
              {task.reviewReasons.map((reason) => (
                <p key={reason} className="text-ink-muted">
                  {reviewWords[reason]}
                </p>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-x-3 text-ink-muted *:wrap-anywhere @min-[44rem]:contents @min-[44rem]:*:w-28">
              <span className="flex items-center gap-1.5">
                <StatusDot status={status} />
                {status?.name}
              </span>
              <span>
                {task.assigneeId ? (
                  <ActorLink id={task.assigneeId} />
                ) : (
                  "No assignee"
                )}
              </span>
              <span>{teams.find(({ id }) => id === task.teamId)?.name}</span>
              <span>
                {task.outcomeId
                  ? projects.find(({ id }) => id === task.outcomeId)?.name
                  : "No project"}
              </span>
            </div>
            {task.included && !task.reviewReasons.length && move?.(task, index)}
            {change && (
              <Button
                className="shrink-0 @min-[44rem]:w-20"
                aria-label={`${task.included ? "Exclude" : "Restore"} ${task.identifier}`}
                aria-disabled={busy || undefined}
                {...writeTrigger}
                onClick={() => change(task, index)}
              >
                {task.included ? "Exclude" : "Restore"}
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
