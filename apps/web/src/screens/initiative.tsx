import {
  type ActorId,
  getInitiativeOutcomeRoute,
  type Initiative,
  InitiativeId,
  listInitiativeTasksRoute,
  MilestoneId,
  type Outcome,
  type OutcomeId,
  RequiredWorkBucket,
  type RequiredWorkReviewReason,
  type RequiredWorkTask,
  saveInitiativeOutcomeRoute,
  type Task,
  type TaskId,
  updateInitiativeRoute,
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
  outcomesQuery,
  projectsQuery,
  shouldRetry,
  statusesQuery,
  unconfirmed,
} from "../api.ts";
import { shortDay } from "../due.ts";
import {
  homeOf,
  keepPlanDraft,
  linkedQuery,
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
import {
  Choices,
  PlanDialog,
  refusal,
  retryOf,
  TaskName,
  useProjectTasks,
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
const choice =
  "min-h-8 min-w-0 rounded px-1.5 py-1 text-left wrap-anywhere hover:bg-hover any-pointer-coarse:min-h-11";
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
  const lifecycle = usePlanSave(kind);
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
  const initiative = "withdrawn" in data ? data : undefined;
  const withdrawn = initiative?.withdrawn;
  const editable = home && !home.archivedAt && !withdrawn;
  const lifecycleControls = initiative && (
    <>
      {home && !home.archivedAt && (
        <Button
          className="justify-self-start"
          aria-disabled={lifecycle.busy || undefined}
          {...writeTrigger}
          onClick={() =>
            !lifecycle.busy &&
            (withdrawn ||
              window.confirm(
                "Withdraw this initiative, so that it leaves the project’s list and cannot be changed until it is reinstated?",
              )) &&
            lifecycle.send(withdrawal(initiative, !withdrawn))
          }
        >
          {withdrawn ? "Reinstate" : "Withdraw"}
        </Button>
      )}
      {lifecycle.alert}
    </>
  );
  return (
    <div className="mx-auto grid max-w-4xl gap-6 px-6 py-8">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h1
          ref={lifecycle.heading}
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
        <>
          <FormAlert>
            This initiative is withdrawn. It can be changed again after it is
            reinstated.
          </FormAlert>
          {lifecycleControls}
        </>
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
        {kind === "milestone" && (
          <Property label="Project">
            <Link
              to="/project/$id"
              params={{ id: homeOf(data) }}
              className="wrap-anywhere underline"
            >
              {home?.name ?? "Open project"}
            </Link>
          </Property>
        )}
      </section>
      {"goal" in data && (
        <section aria-labelledby="initiative-goal" className="min-w-0">
          <h2 id="initiative-goal" className="font-semibold">
            Goal
          </h2>
          <Markdown source={data.goal} />
        </section>
      )}
      {initiative && home && (
        <Projects id={initiative.id} home={home} editable={!!editable} />
      )}
      <RemainingWork
        kind={kind}
        id={id}
        name={data.name}
        home={editable ? home : undefined}
      />
      {!withdrawn && lifecycleControls}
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
  const inProjects = kind === "initiative";
  const linked = useQuery({
    ...linkedQuery(me.id, id as InitiativeId),
    enabled: inProjects,
  });
  const active = useQuery({ ...outcomesQuery(me.id), enabled: inProjects });
  const linkedIds = new Set(linked.data?.map((project) => project.id));
  const tasks = useProjectTasks(
    inProjects
      ? linked.data && active.data?.filter(({ id }) => linkedIds.has(id))
      : [home],
  );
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
      <Choices
        one="task"
        choices={
          required.data && tasks.choices?.filter((task) => !taken.has(task.id))
        }
        retry={retryOf(linked, active, required, ...tasks.lists)}
        empty={`The ${kind} already requires every task of its ${inProjects ? "projects" : "project"}.`}
        text={(task) => `${task.identifier} ${task.title}`}
      >
        {(task) => (
          <button
            key={task.id}
            type="button"
            className={choice}
            onClick={() => onChoose(task)}
          >
            <TaskName task={task} />
          </button>
        )}
      </Choices>
    </DialogContent>
  );
}

type Send = () => Promise<unknown>;

type Change = {
  what: string;
  missing: string;
  done: string;
  to?: string | undefined;
  from: number;
  prepare: () => Promise<Send>;
  sent?: Send;
};

const writeHeaders = (tag: string) => ({
  "idempotency-key": idempotencyKey(),
  "if-match": tag,
});

async function taskSave(
  kind: PlanKind,
  id: PlanId,
  taskId: TaskId,
  done: string,
  target: PlanId | undefined,
): Promise<Send> {
  const params = { id: target ?? id, taskId };
  const read = async (of: PlanId) => {
    const found = await api.request(planKinds[kind].task, {
      params: { id: of, taskId },
    });
    return found.etag;
  };
  const [tag, previous] = await Promise.all([
    read(params.id),
    target && read(id),
  ]);
  const request = {
    params,
    headers: writeHeaders(tag),
    body: {
      included: done !== "Excluded",
      from: previous
        ? { milestoneId: id as MilestoneId, etag: previous }
        : undefined,
    },
  };
  return () => api.request(planKinds[kind].save, request);
}

async function linkSave(
  id: InitiativeId,
  project: Pick<Outcome, "id" | "name">,
  linked: boolean,
): Promise<Send> {
  const params = { id, outcomeId: project.id };
  const [{ etag }, required] = await Promise.all([
    api.request(getInitiativeOutcomeRoute, { params }),
    linked
      ? undefined
      : api.request(listInitiativeTasksRoute, {
          params: { id },
          query: { bucket: "required", outcomeId: project.id, limit: 1 },
        }),
  ]);
  if (
    required?.data.length &&
    !window.confirm(
      `Unlink ${project.name}? Its required tasks then need review until it is linked again, they move to a linked project, or they are excluded.`,
    )
  )
    return async () => false;
  const request = { params, headers: writeHeaders(etag), body: { linked } };
  return () => api.request(saveInitiativeOutcomeRoute, request);
}

function withdrawal(initiative: Initiative, withdrawn: boolean): Change {
  const request = {
    params: { id: initiative.id },
    headers: writeHeaders(initiative.etag),
    body: { withdrawn },
  };
  return {
    what: initiative.name,
    missing: "initiative",
    done: withdrawn ? "Withdrawn" : "Reinstated",
    from: 0,
    prepare: async () => () => api.request(updateInitiativeRoute, request),
  };
}

function usePlanSave(kind: PlanKind, rowSelector?: string) {
  const { data: me } = useSuspenseQuery(meQuery);
  const client = useQueryClient();
  const { announce } = useCommandHost();
  const heading = useRef<HTMLHeadingElement>(null);
  const save = useMutation({
    mutationFn: async (change: Change) => {
      change.sent ??= await change.prepare();
      return change.sent();
    },
    onMutate: () => captureSession(client),
    onSettled: async (saved, error, change, session) => {
      if (!session?.isCurrent()) return;
      if (isProblem(error, "outcome-archived"))
        void client.invalidateQueries({ queryKey: ["outcomes", me.id] });
      await client.invalidateQueries({ queryKey: [`${kind}s`, me.id] });
      if (error || saved === false) return;
      const to = change.to ? ` to ${change.to}` : "";
      announce(`${change.done} ${change.what}${to}.`, true);
    },
  });
  const [from, setFrom] = useState<{ row: number }>();
  useLayoutEffect(() => {
    if (!from || save.isPending || document.activeElement !== document.body)
      return;
    const links = rowSelector
      ? document.querySelectorAll<HTMLElement>(rowSelector)
      : [];
    (links[Math.min(from.row, links.length - 1)] ?? heading.current)?.focus();
  }, [from, save.isPending, rowSelector]);
  const send = (change: Change) => {
    if (save.isPending) return;
    setFrom({ row: change.from });
    save.mutate(change);
  };
  const change = save.variables;
  const alert = save.error && change && (
    <FormAlert>
      {unconfirmed(save.error) &&
      !isProblem(save.error, "planning-suspended") ? (
        change.sent ? (
          <>
            It’s unclear whether {change.what} was {change.done.toLowerCase()}.{" "}
            <Button onClick={() => send(change)}>Try again</Button>
          </>
        ) : (
          `${change.what} could not be read, so nothing was saved. Choose again.`
        )
      ) : isProblem(save.error, "precondition-failed") ||
        isProblem(save.error, "task-not-in-milestone") ? (
        `${change.what} changed meanwhile, so nothing was saved. Check it, then choose again.`
      ) : isProblem(save.error, "task-in-milestone") ? (
        `${change.what} is already in another milestone of this project, so nothing was saved.`
      ) : (
        (refusal(save.error, change.missing) ?? problemMessage(save.error))
      )}
    </FormAlert>
  );
  return { send, busy: save.isPending, alert, heading, setFrom };
}

function Projects({
  id,
  home,
  editable,
}: {
  id: InitiativeId;
  home: Outcome;
  editable: boolean;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const writeTrigger = useWriteTrigger();
  const [linking, setLinking] = useState(false);
  const { send, busy, alert, heading } = usePlanSave(
    "initiative",
    "[data-project-row]",
  );
  const linked = useQuery(linkedQuery(me.id, id));
  const active = useQuery(outcomesQuery(me.id));
  const others = linked.data?.filter((project) => project.id !== home.id) ?? [];
  const taken = new Set([home, ...others].map((project) => project.id));
  const change = (
    project: Pick<Outcome, "id" | "name">,
    link: boolean,
    from: number,
  ) =>
    send({
      what: project.name,
      missing: "project or the initiative",
      done: link ? "Linked" : "Unlinked",
      from,
      prepare: () => linkSave(id, project, link),
    });
  return (
    <Section title="Projects" headingRef={heading}>
      {editable && linked.data && (
        <Dialog open={linking} onOpenChange={setLinking}>
          <DialogTrigger asChild>
            <Button className="justify-self-start" {...writeTrigger}>
              Link project
            </Button>
          </DialogTrigger>
          {linking && (
            <DialogContent title="Link project">
              <Choices
                one="project"
                choices={active.data?.filter(({ id }) => !taken.has(id))}
                retry={retryOf(active)}
                empty="There is no other project to link."
                text={(project) => project.name}
              >
                {(project) => (
                  <button
                    key={project.id}
                    type="button"
                    className={choice}
                    onClick={() => {
                      setLinking(false);
                      change(project, true, 0);
                    }}
                  >
                    {project.name}
                  </button>
                )}
              </Choices>
            </DialogContent>
          )}
        </Dialog>
      )}
      {alert}
      <ul className={rows}>
        {[home, ...others].map((project, at) => (
          <li key={project.id} className={`${row} justify-between`}>
            <span className="min-w-0 wrap-anywhere">
              <Link
                data-project-row
                to="/project/$id"
                params={{ id: project.id }}
                className="underline"
              >
                {project.name}
              </Link>
              {at === 0 && <span className="text-ink-muted"> Home</span>}
            </span>
            {at > 0 &&
              editable &&
              active.data?.some(({ id }) => id === project.id) && (
                <Button
                  className="shrink-0"
                  aria-label={`Unlink ${project.name}`}
                  aria-disabled={busy || undefined}
                  {...writeTrigger}
                  onClick={() => change(project, false, at)}
                >
                  Unlink
                </Button>
              )}
          </li>
        ))}
      </ul>
      {linked.error && !linked.data && (
        <LoadError error={linked.error} onRetry={() => void linked.refetch()} />
      )}
    </Section>
  );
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
  const writeTrigger = useWriteTrigger();
  const [adding, setAdding] = useState(false);
  const { send, busy, alert, heading, setFrom } = usePlanSave(
    kind,
    "[data-work-row]",
  );
  const sendTask = (
    task: Pick<Task, "id" | "identifier">,
    done: Change["done"],
    from: number,
    target?: Pick<Planned, "id" | "name">,
  ) =>
    send({
      what: task.identifier,
      missing: `task or the ${kind}`,
      done,
      to: target?.name,
      from,
      prepare: () => taskSave(kind, id, task.id, done, target?.id),
    });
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
                  sendTask(task, "Added", 0);
                }}
              />
            )}
          </Dialog>
        )}
        {alert}
        {failure ||
          (!latest || moved ? (
            <LoadingRows />
          ) : tasks.length === 0 ? (
            <p className="text-ink-muted">No tasks behind this number.</p>
          ) : (
            <WorkRows
              kind={kind}
              tasks={tasks}
              busy={busy}
              change={
                home &&
                ((task, from) =>
                  sendTask(task, task.included ? "Excluded" : "Restored", from))
              }
              move={
                home && kind === "milestone"
                  ? (task, from) => (
                      <MoveTask
                        id={id}
                        home={home.id}
                        task={task}
                        busy={busy}
                        onChoose={(target) =>
                          sendTask(task, "Moved", from, target)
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
  onChoose: (target: Pick<Planned, "id" | "name">) => void;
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
  onChoose: (target: Pick<Planned, "id" | "name">) => void;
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
          className={choice}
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
