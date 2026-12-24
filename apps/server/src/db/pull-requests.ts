import type { ActorId, CreateTask, TaskId } from "@resolay/schema";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  addressOf,
  canonical,
  type StoredLink,
  urlOf,
} from "../domain/pull-requests.ts";
import type { TaskWrite } from "../domain/tasks.ts";
import type { Queryable, Transaction } from "./client.ts";
import { pullRequest, taskChange, taskPullRequest } from "./schema.ts";

export async function lockPullRequests(
  tx: Transaction,
  pullRequests: CreateTask["pullRequests"] = [],
): Promise<Map<string, string>> {
  const added = [...new Set(pullRequests.map(({ url }) => canonical(url)))]
    .sort()
    .map(addressOf);
  if (added.length === 0) return new Map();
  await tx.insert(pullRequest).values(added).onConflictDoNothing();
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
    .select({ at: pullRequest, link: taskPullRequest })
    .from(taskPullRequest)
    .innerJoin(pullRequest, eq(pullRequest.id, taskPullRequest.pullRequestId))
    .where(eq(taskPullRequest.taskId, taskId));
  return rows.map(({ at, link }) => ({
    id: at.id,
    url: urlOf(at),
    title: link.title,
    createdBy: link.createdBy,
    createdAt: link.createdAt.toISOString(),
  }));
}

export async function saveLinks(
  tx: Transaction,
  { task, links }: TaskWrite,
  actorId: ActorId,
  ids: ReadonlyMap<string, string>,
): Promise<void> {
  if (!links) return;
  const idOf = (url: string) => ids.get(url) as string;
  const { taskId, pullRequestId } = taskPullRequest;
  if (links.removed.length > 0) {
    await tx
      .delete(taskPullRequest)
      .where(
        and(
          eq(taskId, task.id),
          inArray(pullRequestId, links.removed.map(idOf)),
        ),
      );
  }
  if (links.saved.length > 0) {
    await tx
      .insert(taskPullRequest)
      .values(
        links.saved.map((link) => ({
          taskId: task.id,
          pullRequestId: idOf(link.url),
          title: link.title,
          createdBy: link.createdBy,
          createdAt: new Date(link.createdAt),
        })),
      )
      .onConflictDoUpdate({
        target: [taskId, pullRequestId],
        set: {
          title: sql`excluded.title`,
          createdBy: sql`excluded.created_by`,
          createdAt: sql`excluded.created_at`,
        },
      });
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
