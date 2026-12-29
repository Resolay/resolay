import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  type Actor,
  type ActorId,
  archiveNotificationRoute,
  archiveReadNotificationsRoute,
  getNotificationSettingsRoute,
  listNotificationsRoute,
  listOutcomeNoticesRoute,
  listTaskSubscribersRoute,
  readAllNotificationsRoute,
  readAllOutcomeNoticesRoute,
  readTaskNotificationsRoute,
  restoreNotificationRoute,
  subscribeToTaskRoute,
  unsubscribeFromEmailRoute,
  unsubscribeFromTaskRoute,
  updateNotificationRoute,
  updateNotificationSettingsRoute,
  updateOutcomeNoticeRoute,
} from "@resolay/schema";
import { and, eq } from "drizzle-orm";
import { holdTask } from "../../db/held-teams.ts";
import {
  archiveGroup,
  archiveReadUpTo,
  inboxGroups,
  listOutcomeNotices,
  mergeSettings,
  namedNotification,
  ownNotificationSeq,
  readAllOutcomeNotices,
  readAllUpTo,
  readTaskNotifications,
  restoreGroup,
  storedSettings,
  updateGroup,
  updateOutcomeNotice,
} from "../../db/notifications.ts";
import { toActorSummary } from "../../db/projects.ts";
import { actor, appUser, taskSubscriber } from "../../db/schema.ts";
import { readingSubscribersAfter } from "../../db/subscriptions.ts";
import { locateTask } from "../../db/tasks.ts";
import { findUser } from "../../db/users.ts";
import { effectiveSettings } from "../../domain/notification-settings.ts";
import { unsubscribingUser } from "../../email/unsubscribe-token.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorizeHuman,
  authorizeHumanVisit,
  authorizeVisit,
  authorizeWrite,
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
    const { limit, cursor, ...filter } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const groups = await inboxGroups(db, auth.caller, {
      ...filter,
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

  app.openapi(restoreNotificationRoute, async (c) => {
    const auth = await authorizeHumanVisit(c, db, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const named = await namedNotification(db, auth.caller, id, {
      archived: "allowed",
    });
    if (!named) return problem(c, "not-found");
    const together = c.req.valid("query").archivedTogether === "true";
    const taskId = together ? undefined : named.taskId;
    await restoreGroup(db, auth.caller, id, taskId);
    return c.body(null, 204);
  });

  app.openapi(readTaskNotificationsRoute, async (c) => {
    const auth = await authorizeHumanVisit(c, db, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const located = await locateTask(db, auth.caller, c.req.valid("param").ref);
    if (!located) return problem(c, "not-found");
    await readTaskNotifications(
      db,
      auth.caller,
      located.id,
      c.req.valid("json").upToEventSeq,
    );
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
    const [row] = await archiveReadUpTo(db, auth.caller, seq, inboxTab);
    if (row && c.req.valid("query").returnId) return c.json(row.id, 200);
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
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { ref, userId } = c.req.valid("param");
    const targetId = personNamed(userId, auth.caller.actor);
    const refusal = await db.transaction(async (tx) => {
      const held = await holdTask(tx, auth.caller, ref, [targetId]);
      if (!held) return "not-found";
      const [target] = await tx
        .select({
          deactivatedAt: actor.deactivatedAt,
          owner: appUser.owner,
        })
        .from(appUser)
        .innerJoin(actor, eq(actor.id, appUser.actorId))
        .where(eq(appUser.actorId, targetId));
      if (!target || target.deactivatedAt !== null) return "actor-not-eligible";
      if (!held.teamIsOpen && !held.members.has(targetId) && !target.owner) {
        return "actor-not-member";
      }
      await tx
        .insert(taskSubscriber)
        .values({ taskId: held.id, userId: targetId })
        .onConflictDoNothing();
      return null;
    });
    if (refusal) return problem(c, refusal);
    return c.body(null, 204);
  });

  app.openapi(unsubscribeFromTaskRoute, async (c) => {
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { actor: caller } = auth.caller;
    const { ref, userId } = c.req.valid("param");
    const named = personNamed(userId, caller).toLowerCase();
    const refusal = await db.transaction(async (tx) => {
      const held = await holdTask(tx, auth.caller, ref);
      if (!held) return "not-found";
      if (named !== caller.id) return "forbidden";
      await tx
        .delete(taskSubscriber)
        .where(
          and(
            eq(taskSubscriber.taskId, held.id),
            eq(taskSubscriber.userId, caller.id),
          ),
        );
      return null;
    });
    if (refusal) return problem(c, refusal);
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

  const noStore = { "Cache-Control": "private, no-store" };
  app.openapi(listOutcomeNoticesRoute, async (c) => {
    const auth = await authorizeHumanVisit(c, db, "read");
    if ("denied" in auth) return auth.denied;
    const data = await listOutcomeNotices(db, auth.caller);
    return c.json({ data }, 200, noStore);
  });
  app.openapi(updateOutcomeNoticeRoute, async (c) => {
    const auth = await authorizeHumanVisit(c, db, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const item = await updateOutcomeNotice(
      db,
      auth.caller,
      id,
      c.req.valid("json"),
    );
    return item ? c.json(item, 200, noStore) : problem(c, "not-found");
  });
  app.openapi(readAllOutcomeNoticesRoute, async (c) => {
    const auth = await authorizeHumanVisit(c, db, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { through } = c.req.valid("json");
    const ok = await readAllOutcomeNotices(db, auth.caller, through);
    return ok ? c.body(null, 204) : problem(c, "not-found");
  });
}
