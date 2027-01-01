import {
  type ActorId,
  InitiativeId,
  listInitiativeTasksRoute,
  type Outcome,
  RequiredWorkBucket,
  type RequiredWorkReviewReason,
  type RequiredWorkTask,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  infiniteQueryOptions,
  useInfiniteQuery,
  useQueries,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useParams, useSearch } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useState } from "react";
import {
  api,
  meQuery,
  outcomeQuery,
  projectsQuery,
  shouldRetry,
  statusesQuery,
} from "../api.ts";
import { shortDay } from "../due.ts";
import { initiativeQuery } from "../initiatives.ts";
import { outcomeNotFound } from "../outcome-cache.ts";
import { ActorLink } from "../ui/actor-name.tsx";
import { Button } from "../ui/button.tsx";
import { Property } from "../ui/detail-properties.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { Markdown } from "../ui/markdown.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { TaskRowLink } from "../ui/task-row-link.tsx";
import { useToday } from "../ui/when.tsx";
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
  return (
    <div className="mx-auto grid max-w-4xl gap-6 px-6 py-8">
      <h1 tabIndex={-1} className="wrap-anywhere text-2xl font-semibold">
        {data.name}
      </h1>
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
      <RemainingWork id={id} name={data.name} />
    </div>
  );
}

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

function RemainingWork({ id, name }: { id: InitiativeId; name: string }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const client = useQueryClient();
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
      <Section title={`Tasks: ${labels[shown]}`}>
        {failure ||
          (!latest || moved ? (
            <LoadingRows />
          ) : tasks.length === 0 ? (
            <p className="text-ink-muted">No tasks behind this number.</p>
          ) : (
            <WorkRows tasks={tasks} />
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

function WorkRows({ tasks }: { tasks: RequiredWorkTask[] }) {
  const { data: me } = useSuspenseQuery(meQuery);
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
      {tasks.map((task) => {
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
          </li>
        );
      })}
    </ul>
  );
}
