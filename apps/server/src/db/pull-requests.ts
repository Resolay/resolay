import type {
  CreateTask,
  ProjectId,
  PullRequestStage,
  Task,
  TaskId,
} from "@resolay/schema";
import {
  type AnyColumn,
  and,
  asc,
  desc,
  eq,
  inArray,
  lte,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  addressOf,
  canonical,
  decidingLink,
  type StagedLink,
  type StoredLink,
  urlOf,
} from "../domain/pull-requests.ts";
import type { TaskWrite, Writer } from "../domain/tasks.ts";
import {
  type EventActor,
  newEvent,
  previousValues,
  transactWithEvents,
} from "../events/log.ts";
import type { GitHubLink } from "../github/client.ts";
import type { Database, Queryable, Transaction } from "./client.ts";
import { lockTaskGraph, lockTeams } from "./locks.ts";
import {
  githubApp,
  githubRepository,
  project,
  pullRequest,
  removedPullRequest,
  task,
  taskChange,
  taskPullRequest,
} from "./schema.ts";
import { followStages } from "./tasks.ts";

type PullRequestRow = typeof pullRequest.$inferSelect;

const tasksPerTeam = 50;
const fresh = sql`${githubApp.listedAt} > now() - interval '10 minutes'`;
const listed = sql<boolean>`EXISTS (SELECT 1 FROM ${githubRepository} JOIN ${githubApp} ON ${githubApp.id} = ${githubRepository.app} WHERE ${githubRepository.githubId} = ${pullRequest.githubRepositoryId} AND ${fresh})`;
const visibleLink = sql`EXISTS (SELECT 1 FROM ${taskPullRequest} l
  JOIN ${task} t ON t.id = l.task_id JOIN ${project} p ON p.id = t.project_id
  WHERE l.pull_request_id = ${pullRequest.id} AND p.deleted_at IS NULL)`;
const linked = sql`EXISTS (SELECT 1 FROM ${taskPullRequest} WHERE ${taskPullRequest.pullRequestId} = ${pullRequest.id})`;

export const noDetails = {
  title: null,
  headSha: null,
  state: null,
  mergedIntoDefault: null,
  draft: null,
  reviewRequested: null,
  reviewDecision: null,
  checkRuns: null,
  commitStatus: null,
  closedAt: null,
  etags: {},
};
export type ReadValues = Partial<
  Pick<PullRequestRow, keyof typeof noDetails | "githubRepositoryId">
>;

export const cleared = {
  ...noDetails,
  claimedUntil: null,
  nextReadAt: sql`greatest(now(), ${pullRequest.readAt} + interval '10 seconds')`,
  readsWanted: sql`${pullRequest.readsWanted} + 1`,
};

const readSoon = {
  readsWanted: sql`${pullRequest.readsWanted} + 1`,
  nextReadAt: sql`least(${pullRequest.nextReadAt}, greatest(now() + interval '2 seconds', ${pullRequest.readAt} + interval '10 seconds'))`,
};

function valuesOf({ state, draft, reviewRequested, ...row }: PullRequestRow) {
  if (state === null) return null;
  const decided = row.reviewDecision !== "none" && row.reviewDecision;
  const review = decided || (reviewRequested ? "requested" : "none");
  const runs = [row.checkRuns, row.commitStatus];
  const known = (["failing", "pending", "passing"] as const).find(
    (value) => !runs.includes("unknown") && runs.includes(value),
  );
  const checks = known ?? "none";
  return { state, draft: draft === true, review, checks } as const;
}

function detailsOf(row: PullRequestRow) {
  const values = valuesOf(row);
  const readAt = row.readAt?.toISOString();
  return values && readAt
    ? { title: row.title ?? "", ...values, readAt }
    : null;
}

function inOrder(tx: Queryable, where: SQL | undefined) {
  const { id } = pullRequest;
  const held = tx.select({ id }).from(pullRequest).where(where).orderBy(id);
  return inArray(id, held.for("no key update"));
}

const named = ({ owner, name }: { owner: unknown; name: unknown }) =>
  sql<number>`(SELECT min(${githubRepository.githubId}) FROM ${githubRepository} WHERE ${githubRepository.owner} = ${owner} AND ${githubRepository.name} = ${name})`;

export async function bindPullRequests(tx: Queryable): Promise<string[]> {
  const bound = pullRequest.githubRepositoryId;
  const home = sql<number>`coalesce(${named(pullRequest)}, (SELECT ${githubRepository.githubId} FROM ${githubRepository} WHERE ${githubRepository.githubId} = ${bound}))`;
  const changed = await tx
    .update(pullRequest)
    .set({ ...cleared, githubRepositoryId: home })
    .where(inOrder(tx, sql`${home} IS DISTINCT FROM ${bound}`))
    .returning({ id: pullRequest.id });
  return changed.map(({ id }) => id);
}

export async function hasActiveLink(db: Database, id: string) {
  const [row] = await db
    .select({ id: pullRequest.id })
    .from(pullRequest)
    .where(and(eq(pullRequest.id, id), visibleLink));
  return Boolean(row);
}

export async function claimPullRequest(db: Database, { paused }: GitHubLink) {
  return db.transaction(async (tx) => {
    const [app] = await tx.select().from(githubApp).for("share");
    if (!app?.installationId || paused(app.installationId)) return null;
    const { id, nextReadAt, claimedUntil, readsWanted, readsDone } =
      pullRequest;
    const due = tx
      .select({ id })
      .from(pullRequest)
      .where(
        sql`${listed} AND ${visibleLink} AND ${nextReadAt} <= now() AND coalesce(${claimedUntil} < now(), true)`,
      )
      .orderBy(sql`${readsWanted} > ${readsDone} DESC, ${nextReadAt}`)
      .limit(1)
      .for("update", { skipLocked: true });
    const [claimed] = await tx
      .update(pullRequest)
      .set({
        claimedUntil: sql`date_trunc('milliseconds', now()) + interval '60 seconds'`,
      })
      .from(githubRepository)
      .where(
        sql`${id} = (${due}) AND ${githubRepository.githubId} = ${pullRequest.githubRepositoryId}`,
      )
      .returning({ row: pullRequest, repository: githubRepository });
    const { clientId, privateKey, installationId } = app;
    return claimed && { ...claimed, clientId, privateKey, installationId };
  });
}

export async function claimRepository(db: Database, { paused }: GitHubLink) {
  const [app] = await db.select().from(githubApp).where(fresh);
  if (!app?.installationId || paused(app.installationId)) return null;
  const { githubId, pullsDueAt } = githubRepository;
  const due = db
    .select({ githubId })
    .from(githubRepository)
    .where(sql`${pullsDueAt} <= now()`)
    .orderBy(pullsDueAt)
    .limit(1)
    .for("update", { skipLocked: true });
  const [repository] = await db
    .update(githubRepository)
    .set({ pullsDueAt: sql`now() + interval '5 minutes'` })
    .where(eq(githubId, sql`(${due})`))
    .returning();
  const { clientId, privateKey, installationId } = app;
  return repository && { repository, clientId, privateKey, installationId };
}

export async function wantPulls(db: Queryable, repositoryId: number) {
  const { githubId, pullsDueAt } = githubRepository;
  await db
    .update(githubRepository)
    .set({
      pullsDueAt: sql`least(${pullsDueAt}, now() + interval '5 seconds')`,
    })
    .where(eq(githubId, repositoryId));
}

export type PullRequestAt = { repositoryId: number; number: number };

export async function addressToLink(
  tx: Transaction,
  { repositoryId, number }: PullRequestAt,
): Promise<string | null> {
  const [app] = await tx.select().from(githubApp).where(fresh).for("share");
  const [repository] = await tx
    .select()
    .from(githubRepository)
    .where(eq(githubRepository.githubId, repositoryId));
  return app && repository ? urlOf({ ...repository, number }) : null;
}

export async function wasRemoved(
  tx: Transaction,
  taskId: TaskId,
  { repositoryId, number }: PullRequestAt,
): Promise<boolean> {
  const removed = await tx
    .select({ id: pullRequest.id })
    .from(removedPullRequest)
    .innerJoin(
      pullRequest,
      eq(pullRequest.id, removedPullRequest.pullRequestId),
    )
    .where(
      sql`${removedPullRequest.taskId} = ${taskId} AND ${pullRequest.number} = ${number} AND coalesce(${removedPullRequest.githubRepositoryId}, ${pullRequest.githubRepositoryId}) = ${repositoryId}`,
    );
  return removed.length > 0;
}

export type ReadHint = { repositoryId: number } & (
  | { number: number }
  | { headSha: string }
);

export async function wantReads(db: Queryable, hint: ReadHint): Promise<void> {
  const { repositoryId } = hint;
  const affected =
    "number" in hint
      ? eq(pullRequest.number, hint.number)
      : sql`(${pullRequest.headSha} = ${hint.headSha} OR ${pullRequest.nextReadAt} <= now())`;
  const hinted = sql`${pullRequest.githubRepositoryId} = ${repositoryId} AND EXISTS (SELECT 1 FROM ${githubRepository} WHERE ${githubRepository.githubId} = ${repositoryId}) AND ${linked} AND ${affected}`;
  await db.update(pullRequest).set(readSoon).where(inOrder(db, hinted));
}

export async function oldestLinked(
  tx: Transaction,
  pullRequestIds: readonly string[],
): Promise<{ id: TaskId; teamId: ProjectId }[]> {
  const { taskId, pullRequestId, createdAt } = taskPullRequest;
  const { id, projectId } = task;
  const place = sql<number>`row_number() OVER (PARTITION BY ${pullRequestId}, ${projectId} ORDER BY ${createdAt}, ${id})`;
  const ranked = tx
    .select({ id, teamId: projectId, createdAt, place: place.as("place") })
    .from(taskPullRequest)
    .innerJoin(task, eq(id, taskId))
    .where(inArray(pullRequestId, [...pullRequestIds]))
    .as("ranked");
  const links = await tx
    .select({ id: ranked.id, teamId: ranked.teamId })
    .from(ranked)
    .where(lte(ranked.place, tasksPerTeam))
    .orderBy(asc(ranked.createdAt), asc(ranked.id));
  if (!links.length) return [];
  const teams = await lockTeams(
    tx,
    inArray(
      project.id,
      links.map(({ teamId }) => teamId),
    ),
  );
  return links.filter(({ teamId }) => teams.has(teamId));
}

export async function storeRead(
  db: Database,
  row: PullRequestRow,
  read: ReadValues | null,
  wait: string | null,
  by: EventActor,
): Promise<boolean> {
  const { id, claimedUntil, readsWanted } = pullRequest;
  const claim = eq(claimedUntil, row.claimedUntil ?? sql`NULL`);
  const held = and(claim, sql`${claimedUntil} > now()`, listed);
  const written = await transactWithEvents(db, async (tx) => {
    await lockTaskGraph(tx);
    const links = await oldestLinked(tx, [row.id]);
    await tx.select().from(githubApp).for("share");
    const [before] = await tx
      .select()
      .from(pullRequest)
      .where(and(eq(id, row.id), held))
      .for("update");
    if (!before) return { result: false, events: [] };
    const [after = before] = await tx
      .update(pullRequest)
      .set({
        ...(read && {
          ...read,
          readAt: sql`now()`,
          readsDone: row.readsWanted,
        }),
        claimedUntil: null,
        nextReadAt: sql`now() + CASE WHEN ${readsWanted} > ${row.readsWanted} THEN interval '10 seconds' ELSE ${wait}::interval END`,
      })
      .where(eq(id, row.id))
      .returning();
    const moved = read ? await followStages(tx, links) : [];
    const [was, is] = [valuesOf(before), valuesOf(after)];
    const previous = was && is ? previousValues(was, is) : {};
    if (!is || Object.keys(previous).length === 0) {
      return { result: true, events: moved };
    }
    const data = { object: { url: urlOf(after), ...is }, previous };
    const events = links.map(({ id, teamId }) => {
      const subject = { type: "task" as const, id };
      return newEvent("pull_request.updated", by, subject, data, teamId, id);
    });
    return { result: true, events: [...events, ...moved] };
  });
  return written.result;
}

export async function stageOf(
  tx: Transaction,
  taskId: TaskId,
): Promise<(StagedLink & { allIntoDefault: boolean }) | "waits" | null> {
  const { id, closedAt, githubRepositoryId } = pullRequest;
  const rows = await tx
    .select({ at: pullRequest, link: taskPullRequest, in: githubRepository })
    .from(taskPullRequest)
    .innerJoin(pullRequest, eq(id, taskPullRequest.pullRequestId))
    .innerJoin(
      githubRepository,
      eq(githubRepository.githubId, githubRepositoryId),
    )
    .where(
      sql`${taskPullRequest.taskId} = ${taskId} AND ${taskPullRequest.kind} IS DISTINCT FROM 'relates' AND ${listed}`,
    )
    .orderBy(desc(closedAt), asc(taskPullRequest.createdAt), asc(id));
  if (rows.some(({ at }) => !at.state && at.readsWanted > at.readsDone)) {
    return "waits";
  }
  let allIntoDefault = true;
  const links = rows.flatMap(({ at, link, in: { connectedAt } }) => {
    const values = valuesOf(at);
    if (!values || values.state === "closed") return [];
    const { state, draft, review } = values;
    const closes = link.kind !== "contributes";
    if (closes && at.mergedIntoDefault !== true) allIntoDefault = false;
    const byHand = link.kind === null && link.createdAt > connectedAt;
    const since = byHand ? link.createdAt : connectedAt;
    if (state === "merged" && !(at.closedAt && at.closedAt >= since)) return [];
    const opened = review === "none" ? "opened" : "review";
    const stage = state === "merged" ? state : draft ? "draft" : opened;
    return [{ url: urlOf(at), closes, stage } as const];
  });
  const deciding = decidingLink(links);
  return deciding ? { ...deciding, allIntoDefault } : null;
}

export async function lockPullRequests(
  tx: Transaction,
  pullRequests: CreateTask["pullRequests"] = [],
): Promise<Map<string, string>> {
  const added = [...new Set(pullRequests.map(({ url }) => canonical(url)))]
    .sort()
    .map(addressOf);
  if (added.length === 0) return new Map();
  const bound = added.map((at) => ({ ...at, githubRepositoryId: named(at) }));
  await tx.insert(pullRequest).values(bound).onConflictDoNothing();
  const { owner, name, number } = pullRequest;
  const rows = await tx
    .select()
    .from(pullRequest)
    .where(
      inArray(
        sql`(${owner}, ${name}, ${number})`,
        added.map((at) => sql`(${at.owner}, ${at.name}, ${at.number})`),
      ),
    )
    .orderBy(asc(owner), asc(name), asc(number))
    .for("key share");
  return new Map(rows.map((row) => [urlOf(row), row.id]));
}

export async function linksOf(
  db: Queryable,
  taskId: TaskId,
): Promise<(StoredLink & { id: string; repositoryId: number | null })[]> {
  const rows = await db
    .select({ at: pullRequest, link: taskPullRequest, shown: listed })
    .from(taskPullRequest)
    .innerJoin(pullRequest, eq(pullRequest.id, taskPullRequest.pullRequestId))
    .where(eq(taskPullRequest.taskId, taskId));
  return rows.map(({ at, link, shown }) => ({
    id: at.id,
    repositoryId: at.githubRepositoryId,
    url: urlOf(at),
    title: link.title,
    createdBy: link.createdBy,
    createdAt: link.createdAt.toISOString(),
    kind: link.kind,
    details: shown ? detailsOf(at) : null,
  }));
}

export function splitDraft(shown: string | null | undefined) {
  if (shown === undefined) return {};
  const draft = shown === "draft";
  const state = draft ? "open" : (shown as Task["pullRequestState"]);
  return { pullRequestState: state, ...(draft && { pullRequestDraft: draft }) };
}

export function pullRequestStateOf(db: Queryable, taskId: TaskId | AnyColumn) {
  const { id, state, draft } = pullRequest;
  const shown = sql<string>`CASE WHEN ${state} = 'open' AND ${draft} THEN 'draft' ELSE ${state} END`;
  return db
    .select({ state: shown })
    .from(taskPullRequest)
    .innerJoin(pullRequest, eq(id, taskPullRequest.pullRequestId))
    .where(and(eq(taskPullRequest.taskId, taskId), listed))
    .orderBy(
      sql`array_position(array['open', 'draft', 'merged', 'closed'], ${shown})`,
    )
    .limit(1);
}

export async function saveStage(
  tx: Transaction,
  taskId: TaskId,
  pullRequestStage: PullRequestStage | null,
): Promise<void> {
  await tx.update(task).set({ pullRequestStage }).where(eq(task.id, taskId));
}

export async function saveLinks(
  tx: Transaction,
  { task, links }: TaskWrite,
  by: Writer,
  ids: ReadonlyMap<string, string>,
): Promise<void> {
  if (!links) return;
  const idOf = (url: string) => ids.get(url) as string;
  const changed = [...links.removed, ...links.saved.map(({ url }) => url)];
  if (links.history.length > 0) {
    const others = sql`${pullRequest.id} IN (SELECT ${taskPullRequest.pullRequestId} FROM ${taskPullRequest} WHERE ${taskPullRequest.taskId} = ${task.id})`;
    const affected = or(
      inArray(
        pullRequest.id,
        links.saved.map(({ url }) => idOf(url)),
      ),
      and(others, notInArray(pullRequest.id, links.removed.map(idOf))),
    );
    await tx.update(pullRequest).set(readSoon).where(inOrder(tx, affected));
  }
  const unlinked = and(
    inArray(pullRequest.id, changed.map(idOf)),
    sql`NOT ${linked}`,
  );
  if (links.removed.length > 0 && by.kind !== "system") {
    const { id, githubRepositoryId } = pullRequest;
    const removed = await tx
      .select({ pullRequestId: id, githubRepositoryId })
      .from(pullRequest)
      .where(inArray(id, links.removed.map(idOf)));
    await tx
      .insert(removedPullRequest)
      .values(removed.map((row) => ({ ...row, taskId: task.id })))
      .onConflictDoNothing();
  }
  const { readsWanted } = pullRequest;
  await tx
    .update(pullRequest)
    .set({ ...cleared, readsWanted })
    .where(inOrder(tx, unlinked));
  await tx
    .delete(taskPullRequest)
    .where(
      and(
        eq(taskPullRequest.taskId, task.id),
        inArray(taskPullRequest.pullRequestId, changed.map(idOf)),
      ),
    );
  if (links.saved.length > 0) {
    await tx.insert(taskPullRequest).values(
      links.saved.map((link) => ({
        taskId: task.id,
        pullRequestId: idOf(link.url),
        title: link.title,
        createdBy: link.createdBy,
        createdAt: new Date(link.createdAt),
        kind: link.kind,
      })),
    );
  }
  const [app] = await tx.select().from(githubApp).where(fresh);
  const nothingCounts = app && (await stageOf(tx, task.id)) === null;
  if (links.live.length === 0 || nothingCounts) {
    await saveStage(tx, task.id, null);
  }
  if (links.history.length === 0) return;
  await tx.insert(taskChange).values(
    links.history.map((changes) => ({
      taskId: task.id,
      actorId: by.id,
      changes,
      createdAt: new Date(task.updatedAt),
    })),
  );
}
