import type { ActorId, TaskId } from "@resolay/schema";
import { asc, eq, inArray, sql } from "drizzle-orm";
import {
  addressOf,
  canonical,
  type PullRequestEdits,
  type StoredLink,
  urlOf,
} from "../domain/pull-requests.ts";
import type { TaskWrite } from "../domain/tasks.ts";
import type { Queryable, Transaction } from "./client.ts";
import { pullRequest, taskChange, taskPullRequest } from "./schema.ts";

export async function lockPullRequests(
  tx: Transaction,
  { pullRequests = [], removePullRequests = [] }: PullRequestEdits,
): Promise<Map<string, string>> {
  const added = [...new Set(pullRequests.map(({ url }) => canonical(url)))];
  const named = [...added, ...removePullRequests.map(canonical)];
  if (named.length === 0) return new Map();
  if (added.length > 0) {
    const inAddressOrder = added.sort().map(addressOf);
    await tx.insert(pullRequest).values(inAddressOrder).onConflictDoNothing();
  }
  const { owner, name, number } = pullRequest;
  const rows = await tx
    .select()
    .from(pullRequest)
    .where(
      inArray(
        sql`(${owner}, ${name}, ${number})`,
        named
          .map(addressOf)
          .map((at) => sql`(${at.owner}, ${at.name}, ${at.number})`),
      ),
    )
    .orderBy(asc(owner), asc(name), asc(number))
    .for("key share");
  return new Map(rows.map((row) => [urlOf(row), row.id]));
}

export async function linksOf(
  db: Queryable,
  taskId: TaskId,
): Promise<StoredLink[]> {
  const rows = await db
    .select({ at: pullRequest, link: taskPullRequest })
    .from(taskPullRequest)
    .innerJoin(pullRequest, eq(pullRequest.id, taskPullRequest.pullRequestId))
    .where(eq(taskPullRequest.taskId, taskId));
  return rows.map(({ at, link }) => ({
    url: urlOf(at),
    title: link.title,
    createdBy: link.createdBy,
    createdAt: link.createdAt.toISOString(),
    removedBy: link.removedBy,
    removedAt: link.removedAt?.toISOString() ?? null,
  }));
}

export async function saveLinks(
  tx: Transaction,
  { task, links }: TaskWrite,
  actorId: ActorId,
  ids: ReadonlyMap<string, string>,
): Promise<void> {
  if (!links) return;
  await tx
    .insert(taskPullRequest)
    .values(
      links.saved.map((link) => ({
        taskId: task.id,
        pullRequestId: ids.get(link.url) as string,
        title: link.title,
        createdBy: link.createdBy,
        createdAt: new Date(link.createdAt),
        removedBy: link.removedBy,
        removedAt: link.removedAt === null ? null : new Date(link.removedAt),
      })),
    )
    .onConflictDoUpdate({
      target: [taskPullRequest.taskId, taskPullRequest.pullRequestId],
      set: {
        title: sql`excluded.title`,
        createdBy: sql`excluded.created_by`,
        createdAt: sql`excluded.created_at`,
        removedBy: sql`excluded.removed_by`,
        removedAt: sql`excluded.removed_at`,
      },
    });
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
