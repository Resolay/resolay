import type { ActorId, CreateTask, TaskId } from "@resolay/schema";
import {
  type AnyColumn,
  and,
  asc,
  eq,
  inArray,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  addressOf,
  canonical,
  type StoredLink,
  urlOf,
} from "../domain/pull-requests.ts";
import type { TaskWrite } from "../domain/tasks.ts";
import {
  type EventActor,
  newEvent,
  previousValues,
  transactWithEvents,
} from "../events/log.ts";
import type { GitHubLink } from "../github/client.ts";
import type { Database, Queryable, Transaction } from "./client.ts";
import {
  githubApp,
  githubRepository,
  pullRequest,
  task,
  taskChange,
  taskPullRequest,
} from "./schema.ts";

type PullRequestRow = typeof pullRequest.$inferSelect;

const eventsPerTeam = 50;
const listed = sql<boolean>`EXISTS (SELECT 1 FROM ${githubRepository} JOIN ${githubApp} ON ${githubApp.id} = ${githubRepository.app} WHERE ${githubRepository.githubId} = ${pullRequest.githubRepositoryId} AND ${githubApp.listedAt} > now() - interval '10 minutes')`;
const linked = sql`EXISTS (SELECT 1 FROM ${taskPullRequest} WHERE ${taskPullRequest.pullRequestId} = ${pullRequest.id})`;

export const noDetails = {
  title: null,
  headSha: null,
  state: null,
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

export async function bindPullRequests(tx: Queryable): Promise<void> {
  const bound = pullRequest.githubRepositoryId;
  const home = sql<number>`coalesce(${named(pullRequest)}, (SELECT ${githubRepository.githubId} FROM ${githubRepository} WHERE ${githubRepository.githubId} = ${bound}))`;
  await tx
    .update(pullRequest)
    .set({ ...cleared, githubRepositoryId: home })
    .where(inOrder(tx, sql`${home} IS DISTINCT FROM ${bound}`));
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
        sql`${listed} AND ${linked} AND ${nextReadAt} <= now() AND coalesce(${claimedUntil} < now(), true)`,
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

export type ReadHint = { repositoryId: number } & (
  | { number: number }
  | { headSha: string }
);

export async function wantReads(db: Queryable, hint: ReadHint): Promise<void> {
  const { repositoryId } = hint;
  const { id, nextReadAt, readAt } = pullRequest;
  const affected =
    "number" in hint
      ? eq(pullRequest.number, hint.number)
      : sql`(${pullRequest.headSha} = ${hint.headSha} OR ${nextReadAt} <= now())`;
  const hinted = db
    .select({ id })
    .from(pullRequest)
    .where(
      sql`${pullRequest.githubRepositoryId} = ${repositoryId} AND EXISTS (SELECT 1 FROM ${githubRepository} WHERE ${githubRepository.githubId} = ${repositoryId}) AND ${linked} AND ${affected}`,
    )
    .orderBy(asc(id))
    .for("no key update");
  await db
    .update(pullRequest)
    .set({
      readsWanted: sql`${pullRequest.readsWanted} + 1`,
      nextReadAt: sql`least(${nextReadAt}, greatest(now() + interval '2 seconds', ${readAt} + interval '10 seconds'))`,
    })
    .where(inArray(id, hinted));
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
    const [was, is] = [valuesOf(before), valuesOf(after)];
    const previous = was && is ? previousValues(was, is) : {};
    if (!is || Object.keys(previous).length === 0) {
      return { result: true, events: [] };
    }
    const { taskId, pullRequestId, createdAt } = taskPullRequest;
    await tx.execute(
      sql`SELECT FROM ${task} WHERE ${task.id} IN (SELECT ${taskId} FROM ${taskPullRequest} WHERE ${pullRequestId} = ${row.id}) ORDER BY ${task.id} FOR KEY SHARE`,
    );
    const links = await tx
      .select({ id: task.id, teamId: task.projectId })
      .from(taskPullRequest)
      .innerJoin(task, eq(task.id, taskId))
      .where(eq(pullRequestId, row.id))
      .orderBy(asc(createdAt), asc(task.id));
    const data = { object: { url: urlOf(after), ...is }, previous };
    const sent = new Map<string, number>();
    const events = links.flatMap(({ id, teamId }) => {
      sent.set(teamId, (sent.get(teamId) ?? 0) + 1);
      if ((sent.get(teamId) ?? 0) > eventsPerTeam) return [];
      const subject = { type: "task" as const, id };
      return newEvent("pull_request.updated", by, subject, data, teamId, id);
    });
    return { result: true, events };
  });
  return written.result;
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
): Promise<(StoredLink & { id: string })[]> {
  const rows = await db
    .select({ at: pullRequest, link: taskPullRequest, shown: listed })
    .from(taskPullRequest)
    .innerJoin(pullRequest, eq(pullRequest.id, taskPullRequest.pullRequestId))
    .where(eq(taskPullRequest.taskId, taskId));
  return rows.map(({ at, link, shown }) => ({
    id: at.id,
    url: urlOf(at),
    title: link.title,
    createdBy: link.createdBy,
    createdAt: link.createdAt.toISOString(),
    details: shown ? detailsOf(at) : null,
  }));
}

export function pullRequestStateOf(db: Queryable, taskId: TaskId | AnyColumn) {
  const { id, state } = pullRequest;
  return db
    .select({ state })
    .from(taskPullRequest)
    .innerJoin(pullRequest, eq(id, taskPullRequest.pullRequestId))
    .where(and(eq(taskPullRequest.taskId, taskId), listed))
    .orderBy(sql`array_position(array['open', 'merged', 'closed'], ${state})`)
    .limit(1);
}

export async function saveLinks(
  tx: Transaction,
  { task, links }: TaskWrite,
  actorId: ActorId,
  ids: ReadonlyMap<string, string>,
): Promise<void> {
  if (!links) return;
  const idOf = (url: string) => ids.get(url) as string;
  const changed = [...links.removed, ...links.saved.map(({ url }) => url)];
  const unlinked = and(
    inArray(pullRequest.id, changed.map(idOf)),
    sql`NOT ${linked}`,
  );
  await tx.update(pullRequest).set(cleared).where(inOrder(tx, unlinked));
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
      })),
    );
  }
  if (links.history.length === 0) return;
  await tx.insert(taskChange).values(
    links.history.map((changes) => ({
      taskId: task.id,
      actorId,
      changes,
      createdAt: new Date(task.updatedAt),
    })),
  );
}
