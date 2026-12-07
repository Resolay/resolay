import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  type ActorId,
  archiveNotificationRoute,
  archiveReadNotificationsRoute,
  getNotificationSettingsRoute,
  listNotificationsRoute,
  listTaskSubscribersRoute,
  readAllNotificationsRoute,
  subscribeToTaskRoute,
  unsubscribeFromTaskRoute,
  updateNotificationRoute,
  updateNotificationSettingsRoute,
} from "@resolay/schema";
import { and, eq, inArray } from "drizzle-orm";
import {
  archiveGroup,
  archiveReadUpTo,
  inboxGroups,
  mergeSettings,
  namedNotification,
  ownNotificationSeq,
  readAllUpTo,
  storedSettings,
  updateGroup,
} from "../../db/notifications.ts";
import { actorSummaries, toActorSummary } from "../../db/projects.ts";
import {
  actor,
  appUser,
  projectMember,
  taskSubscriber,
} from "../../db/schema.ts";
import { readingSubscribersAfter } from "../../db/subscriptions.ts";
import { locateTask } from "../../db/tasks.ts";
import { effectiveSettings } from "../../domain/notification-settings.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorize, authorizeHuman } from "../caller.ts";
import { decodeCursor } from "../pagination.ts";
import { problem } from "../problem.ts";

export function registerNotificationRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, emailConfigured }: AppDependencies,
): void {
  const support = { emailConfigured };

  app.openapi(listNotificationsRoute, async (c) => {
    const auth = authorizeHuman(c, "read");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor, unreadOnly, includeSnoozed } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const groups = await inboxGroups(db, auth.user, {
      unreadOnly,
      includeSnoozed,
      limit: limit + 1,
      ...(start.after !== null && { beforeId: start.after }),
    });
    const shown = groups.slice(0, limit);
    const last = shown.at(-1);
    return c.json(
      {
        data: shown,
        nextCursor:
          groups.length > limit && last
            ? Buffer.from(last.id).toString("base64url")
            : null,
      },
      200,
    );
  });

  app.openapi(updateNotificationRoute, async (c) => {
    const auth = authorizeHuman(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const named = await namedNotification(
      db,
      auth.user,
      c.req.valid("param").id,
      { archived: "refused" },
    );
    if (!named) return problem(c, "not-found");
    await updateGroup(db, auth.user, named, c.req.valid("json"));
    const [group] = await inboxGroups(db, auth.user, {
      unreadOnly: false,
      includeSnoozed: true,
      taskId: named.taskId,
      limit: 1,
    });
    if (!group) return problem(c, "not-found");
    return c.json(group, 200);
  });

  app.openapi(archiveNotificationRoute, async (c) => {
    const auth = authorizeHuman(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const named = await namedNotification(
      db,
      auth.user,
      c.req.valid("param").id,
      { archived: "allowed" },
    );
    if (!named) return problem(c, "not-found");
    await archiveGroup(db, auth.user, named);
    return c.body(null, 204);
  });

  app.openapi(readAllNotificationsRoute, async (c) => {
    const auth = authorizeHuman(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const seq = await ownNotificationSeq(
      db,
      auth.user,
      c.req.valid("json").upToId,
    );
    if (seq === null) return problem(c, "not-found");
    await readAllUpTo(db, auth.user, seq);
    return c.body(null, 204);
  });

  app.openapi(archiveReadNotificationsRoute, async (c) => {
    const auth = authorizeHuman(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const seq = await ownNotificationSeq(
      db,
      auth.user,
      c.req.valid("json").upToId,
    );
    if (seq === null) return problem(c, "not-found");
    await archiveReadUpTo(db, auth.user, seq);
    return c.body(null, 204);
  });

  app.openapi(listTaskSubscribersRoute, async (c) => {
    const auth = authorize(c, "read");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const located = await locateTask(
      db,
      auth.caller.actor,
      c.req.valid("param").ref,
    );
    if (!located) return problem(c, "not-found");
    const rows = await readingSubscribersAfter(
      db,
      located.id,
      start.after,
      limit,
    );
    const shown = rows.slice(0, limit);
    const people =
      shown.length === 0
        ? []
        : await actorSummaries(db)
            .where(
              inArray(
                actor.id,
                shown.map((row) => row.userId),
              ),
            )
            .orderBy(actor.id);
    const last = shown.at(-1);
    return c.json(
      {
        data: people.map(toActorSummary),
        nextCursor:
          rows.length > limit && last
            ? Buffer.from(last.userId).toString("base64url")
            : null,
      },
      200,
    );
  });

  app.openapi(subscribeToTaskRoute, async (c) => {
    const auth = authorize(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { actor: caller } = auth.caller;
    const { ref, userId } = c.req.valid("param");
    const located = await locateTask(db, caller, ref);
    if (!located) return problem(c, "not-found");
    const targetId = (userId === "me" ? caller.id : userId) as ActorId;
    const [target] = await db
      .select({ deactivatedAt: actor.deactivatedAt })
      .from(appUser)
      .innerJoin(actor, eq(actor.id, appUser.actorId))
      .where(eq(appUser.actorId, targetId));
    if (!target || target.deactivatedAt !== null) {
      return problem(c, "actor-not-eligible");
    }
    if (targetId !== caller.id) {
      const [member] = await db
        .select({ actorId: projectMember.actorId })
        .from(projectMember)
        .where(
          and(
            eq(projectMember.projectId, located.projectId),
            eq(projectMember.actorId, targetId),
          ),
        );
      if (!member) return problem(c, "actor-not-member");
    }
    await db
      .insert(taskSubscriber)
      .values({ taskId: located.id, userId: targetId })
      .onConflictDoNothing();
    return c.body(null, 204);
  });

  app.openapi(unsubscribeFromTaskRoute, async (c) => {
    const auth = authorize(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { actor: caller } = auth.caller;
    const { ref, userId } = c.req.valid("param");
    const located = await locateTask(db, caller, ref);
    if (!located) return problem(c, "not-found");
    await db
      .delete(taskSubscriber)
      .where(
        and(
          eq(taskSubscriber.taskId, located.id),
          eq(
            taskSubscriber.userId,
            (userId === "me" ? caller.id : userId) as ActorId,
          ),
        ),
      );
    return c.body(null, 204);
  });

  app.openapi(getNotificationSettingsRoute, async (c) => {
    const auth = authorizeHuman(c, "read");
    if ("denied" in auth) return auth.denied;
    const stored = await storedSettings(db, auth.user.id);
    return c.json(effectiveSettings(stored, support), 200);
  });

  app.openapi(updateNotificationSettingsRoute, async (c) => {
    const auth = authorizeHuman(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const merged = await mergeSettings(db, auth.user.id, c.req.valid("json"));
    return c.json(effectiveSettings(merged, support), 200);
  });
}
