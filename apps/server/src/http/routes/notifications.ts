import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  type Actor,
  type ActorId,
  archiveNotificationRoute,
  archiveReadNotificationsRoute,
  getNotificationSettingsRoute,
  listNotificationsRoute,
  listTaskSubscribersRoute,
  readAllNotificationsRoute,
  subscribeToTaskRoute,
  unsubscribeFromEmailRoute,
  unsubscribeFromTaskRoute,
  updateNotificationRoute,
  updateNotificationSettingsRoute,
} from "@resolay/schema";
import { and, eq } from "drizzle-orm";
import { holdCallerRole } from "../../db/locks.ts";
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
import { memberKey, toActorSummary } from "../../db/projects.ts";
import {
  actor,
  appUser,
  projectMember,
  taskSubscriber,
} from "../../db/schema.ts";
import { readingSubscribersAfter } from "../../db/subscriptions.ts";
import { locateTask } from "../../db/tasks.ts";
import { findUser } from "../../db/users.ts";
import { effectiveSettings } from "../../domain/notification-settings.ts";
import { unsubscribingUser } from "../../email/unsubscribe-token.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorize,
  authorizeHuman,
  authorizeHumanVisit,
  authorizeVisit,
} from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";

function personNamed(userId: ActorId | "me", caller: Actor): ActorId {
  return userId === "me" ? caller.id : userId;
}

export function registerNotificationRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, secretKey, emailConfigured }: AppDependencies,
): void {
  const support = { emailConfigured };

  app.openapi(listNotificationsRoute, async (c) => {
    const auth = await authorizeHumanVisit(c, db, "read");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor, unreadOnly, includeSnoozed } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const groups = await inboxGroups(db, auth.caller, {
      unreadOnly,
      includeSnoozed,
      limit: limit + 1,
      ...(start.after !== null && { beforeId: start.after }),
    });
    const { data, nextCursor } = pageOf(groups, limit, ({ shown }) => shown);
    return c.json(
      { data: data.filter((shown) => shown !== null), nextCursor },
      200,
    );
  });

  app.openapi(updateNotificationRoute, async (c) => {
    const auth = await authorizeHumanVisit(c, db, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const named = await namedNotification(
      db,
      auth.caller,
      c.req.valid("param").id,
      { archived: "refused" },
    );
    if (!named) return problem(c, "not-found");
    await updateGroup(db, auth.user, named, c.req.valid("json"));
    const [group] = await inboxGroups(db, auth.caller, {
      unreadOnly: false,
      includeSnoozed: true,
      taskId: named.taskId,
      limit: 1,
    });
    if (!group?.shown) return problem(c, "not-found");
    return c.json(group.shown, 200);
  });

  app.openapi(archiveNotificationRoute, async (c) => {
    const auth = await authorizeHumanVisit(c, db, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const named = await namedNotification(
      db,
      auth.caller,
      c.req.valid("param").id,
      { archived: "allowed" },
    );
    if (!named) return problem(c, "not-found");
    await archiveGroup(db, auth.user, named);
    return c.body(null, 204);
  });

  app.openapi(readAllNotificationsRoute, async (c) => {
    const auth = await authorizeHumanVisit(c, db, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { upToId, inboxTab } = c.req.valid("json");
    const seq = await ownNotificationSeq(db, auth.user, upToId);
    if (seq === null) return problem(c, "not-found");
    await readAllUpTo(db, auth.caller, seq, inboxTab);
    return c.body(null, 204);
  });

  app.openapi(archiveReadNotificationsRoute, async (c) => {
    const auth = await authorizeHumanVisit(c, db, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { upToId, inboxTab } = c.req.valid("json");
    const seq = await ownNotificationSeq(db, auth.user, upToId);
    if (seq === null) return problem(c, "not-found");
    await archiveReadUpTo(db, auth.caller, seq, inboxTab);
    return c.body(null, 204);
  });

  app.openapi(listTaskSubscribersRoute, async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const located = await locateTask(db, auth.caller, c.req.valid("param").ref);
    if (!located) return problem(c, "not-found");
    const rows = await readingSubscribersAfter(
      db,
      auth.caller,
      located.id,
      start.after,
      limit,
    );
    return c.json(pageOf(rows, limit, toActorSummary), 200);
  });

  app.openapi(subscribeToTaskRoute, async (c) => {
    const auth = authorize(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { actor: caller } = auth.caller;
    const { ref, userId } = c.req.valid("param");
    const located = await locateTask(db, auth.caller, ref);
    if (!located) return problem(c, "not-found");
    const targetId = personNamed(userId, caller);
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
        .where(memberKey(located.projectId, targetId));
      if (!member) return problem(c, "actor-not-member");
    }
    const subscribed = await db.transaction(async (tx) => {
      await holdCallerRole(tx, auth.caller);
      if (!(await locateTask(tx, auth.caller, located.id))) return false;
      await tx
        .insert(taskSubscriber)
        .values({ taskId: located.id, userId: targetId })
        .onConflictDoNothing();
      return true;
    });
    if (!subscribed) return problem(c, "not-found");
    return c.body(null, 204);
  });

  app.openapi(unsubscribeFromTaskRoute, async (c) => {
    const auth = authorize(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { actor: caller } = auth.caller;
    const { ref, userId } = c.req.valid("param");
    const located = await locateTask(db, auth.caller, ref);
    if (!located) return problem(c, "not-found");
    if (personNamed(userId, caller).toLowerCase() !== caller.id) {
      return problem(c, "forbidden");
    }
    const unsubscribed = await db.transaction(async (tx) => {
      await holdCallerRole(tx, auth.caller);
      if (!(await locateTask(tx, auth.caller, located.id))) return false;
      await tx
        .delete(taskSubscriber)
        .where(
          and(
            eq(taskSubscriber.taskId, located.id),
            eq(taskSubscriber.userId, caller.id),
          ),
        );
      return true;
    });
    if (!unsubscribed) return problem(c, "not-found");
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

  app.openapi(unsubscribeFromEmailRoute, async (c) => {
    const userId = unsubscribingUser(secretKey, c.req.valid("query").token);
    if (!userId || !(await findUser(db, userId))) {
      return problem(c, "forbidden");
    }
    await mergeSettings(db, userId, {
      notificationChannelPreferences: { email: false },
    });
    return c.body(null, 204);
  });
}
