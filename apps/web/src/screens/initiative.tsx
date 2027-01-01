import {
  type ActorId,
  getInitiativeTaskRoute,
  InitiativeId,
  listInitiativeTasksRoute,
  type Outcome,
  RequiredWorkBucket,
  type RequiredWorkReviewReason,
  type RequiredWorkTask,
  saveInitiativeTaskRoute,
  type Task,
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
import { useEffect, useLayoutEffect, useRef, useState } from "react";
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
import { initiativeQuery } from "../initiatives.ts";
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
import {
  InitiativeDialog,
  refusal,
  TaskChoices,
} from "./initiative-create.tsx";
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
const reviewWords: Record<RequiredWorkReviewReason, string> = {
  outsideScope: "Outside the initiative’s projects",
  archivedUnfinished: "Archived before it was finished",
};

export function InitiativeScreen() {
  const { id } = useParams({ from: "/app/initiative/$id" });
  const parsed = InitiativeId.safeParse(id);
  return parsed.success ? (
    <LoadedInitiative key={parsed.data} id={parsed.data} />
  ) : (
    <NotFound />
  );
}

function LoadedInitiative({ id }: { id: InitiativeId }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const today = useToday();
  const { data, error, refetch } = useQuery(initiativeQuery(me.id, id));
  const { data: home } = useQuery({
    ...outcomeQuery(me.id, data?.homeOutcomeId as Outcome["id"]),
    enabled: Boolean(data),
  });
  const [editing, setEditing] = useState(false);
  const writeTrigger = useWriteTrigger();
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
  const editable = home && !home.archivedAt && !data.withdrawn;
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
              <InitiativeDialog
                outcome={home}
                base={data}
                reload={async () => {
                  const { data, isSuccess } = await refetch();
                  return isSuccess ? (data ?? undefined) : undefined;
                }}
                onClose={() => setEditing(false)}
              />
            )}
          </Dialog>
        )}
      </div>
      {data.ownerNeedsReassignment && (
        <FormAlert>
          This initiative needs a new owner. The current one is no longer active
          in the teams of its project that you can see.
        </FormAlert>
      )}
      <section aria-label="Properties" className="grid gap-2">
        <Property label="Owner">
          <ActorLink id={data.ownerId} />
        </Property>
        <Property label="Target date">
          {shortDay(data.targetOn, today)}
        </Property>
        <Property label="Project">
          <Link
            to="/project/$id"
            params={{ id: data.homeOutcomeId }}
            className="wrap-anywhere underline"
          >
            {home?.name ?? "Open project"}
          </Link>
        </Property>
      </section>
      <section aria-labelledby="initiative-goal" className="min-w-0">
        <h2 id="initiative-goal" className="font-semibold">
          Goal
        </h2>
        <Markdown source={data.goal} />
      </section>
      <RemainingWork
        id={id}
        name={data.name}
        home={editable ? home : undefined}
      />
    </div>
  );
}

function AddTask({
  id,
  home,
  onChoose,
}: {
  id: InitiativeId;
  home: Outcome;
  onChoose: (task: Task) => void;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const teamIds = home.teams.map((team) => team.id);
  const tasks = useQuery(outcomeTasksQuery(me.id, home.id, teamIds));
  const required = useQuery({
    queryKey: ["initiatives", me.id, "required", id],
    queryFn: ({ signal }) =>
      api.requestAll(listInitiativeTasksRoute, {
        params: { id },
        query: { bucket: "required", limit: 200 },
        signal,
      }),
    staleTime: 0,
    gcTime: 0,
  });
  const taken = new Set(required.data?.map((task) => task.id));
  const failed = [tasks, required].filter((read) => read.isError && !read.data);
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
          failed.length
            ? () => {
                for (const read of failed) void read.refetch();
              }
            : undefined
        }
        empty="The initiative already requires every task of its project."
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
  done: "Added" | "Excluded" | "Restored";
  from: number;
  headers?: { "idempotency-key": string; "if-match": string };
};

const deniesWork = (error: unknown) =>
  isProblem(error) &&
  ([403, 404].includes(error.status) || error.slug === "planning-suspended");

const workQuery = (person: ActorId, id: InitiativeId, bucket: Shown) =>
  infiniteQueryOptions({
    queryKey: ["initiatives", person, "work", id, bucket],
    queryFn: ({ client, pageParam, signal }) =>
      api
        .request(listInitiativeTasksRoute, {
          params: { id },
          query: { bucket, cursor: pageParam },
          signal,
        })
        .catch((error: unknown) => {
          if (deniesWork(error))
            void client.invalidateQueries({
              queryKey: initiativeQuery(person, id).queryKey,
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
  id,
  name,
  home,
}: {
  id: InitiativeId;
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
      const params = { id, taskId: change.task.id };
      change.headers ??= {
        "idempotency-key": idempotencyKey(),
        "if-match": (await api.request(getInitiativeTaskRoute, { params }))
          .etag,
      };
      return api.request(saveInitiativeTaskRoute, {
        params,
        headers: change.headers,
        body: { included: change.done !== "Excluded" },
      });
    },
    onMutate: () => captureSession(client),
    onSettled: async (_, error, change, session) => {
      if (!session?.isCurrent()) return;
      if (isProblem(error, "outcome-archived"))
        void client.invalidateQueries({ queryKey: ["outcomes", me.id] });
      await client.invalidateQueries({ queryKey: ["initiatives", me.id] });
      if (!error) announce(`${change.done} ${change.task.identifier}.`, true);
    },
  });
  useLayoutEffect(() => {
    const change = save.variables;
    if (save.isPending || !change) return;
    if (document.activeElement !== document.body) return;
    const links = document.querySelectorAll<HTMLElement>("[data-work-row]");
    (
      links[Math.min(change.from, links.length - 1)] ?? heading.current
    )?.focus();
  }, [save.isPending, save.variables]);
  const send = (change: TaskChange) => {
    if (!save.isPending) save.mutate(change);
  };
  const search = useSearch({ from: "/app/initiative/$id" });
  const shown = shownBucket.parse(search.show);
  const options = workQuery(me.id, id, shown);
  const list = useInfiniteQuery(options);
  const pages = list.data?.pages ?? [];
  const latest = pages.at(-1);
  const counted = JSON.stringify(latest?.counts);
  const moved = pages.some((page) => JSON.stringify(page.counts) !== counted);
  useEffect(() => {
    if (moved) void client.resetQueries({ queryKey: options.queryKey });
  });
  const [added, setAdded] = useState<{ from: number }>();
  useLayoutEffect(() => {
    if (added && document.activeElement === document.body)
      document
        .querySelectorAll<HTMLElement>("[data-work-row]")
        [added.from]?.focus();
  }, [added]);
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
            explanation="initiative-notice"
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
                  to="/initiative/$id"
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
        <p id="initiative-notice" className="text-[13px] text-ink-muted">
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
        {save.error && save.variables && (
          <TaskRefusal
            change={save.variables}
            error={save.error}
            retry={send}
          />
        )}
        {failure ||
          (!latest || moved ? (
            <LoadingRows />
          ) : tasks.length === 0 ? (
            <p className="text-ink-muted">No tasks behind this number.</p>
          ) : (
            <WorkRows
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
            />
          ))}
        {isFetchNextPageError && <ErrorAlert error={error} />}
        {list.hasNextPage && !failure && (
          <Button
            className="justify-self-start"
            aria-disabled={list.isFetching}
            onClick={async (event) => {
              const focused = document.activeElement === event.currentTarget;
              const from = tasks.length;
              const next = await list.fetchNextPage({ cancelRefetch: false });
              if (focused && !next.hasNextPage) setAdded({ from });
            }}
          >
            Load more
          </Button>
        )}
      </Section>
    </>
  );
}

function TaskRefusal({
  change,
  error,
  retry,
}: {
  change: TaskChange;
  error: Error;
  retry: (change: TaskChange) => void;
}) {
  const { identifier } = change.task;
  const unclear =
    change.headers &&
    unconfirmed(error) &&
    !isProblem(error, "planning-suspended");
  return (
    <FormAlert>
      {unclear ? (
        <>
          It’s unclear whether {identifier} was {change.done.toLowerCase()}.{" "}
          <Button onClick={() => retry(change)}>Try again</Button>
        </>
      ) : isProblem(error, "precondition-failed") ? (
        `${identifier} changed meanwhile, so nothing was saved. Check it, then choose again.`
      ) : (
        (refusal(error, "task or the initiative") ?? problemMessage(error))
      )}
    </FormAlert>
  );
}

function WorkRows({
  tasks,
  busy,
  change,
}: {
  tasks: RequiredWorkTask[];
  busy: boolean;
  change: ((task: RequiredWorkTask, from: number) => void) | undefined;
}) {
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
    <ul className={`@container ${rows}`}>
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
