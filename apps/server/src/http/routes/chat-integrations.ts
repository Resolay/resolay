import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  ChatIntegration,
  ChatIntegrationId,
  createMyChatIntegrationRoute,
  createProjectChatIntegrationRoute,
  createTeamChatIntegrationRoute,
  deleteChatIntegrationRoute,
  listMyChatIntegrationsRoute,
  listProjectChatIntegrationsRoute,
  listTeamChatIntegrationsRoute,
  type ProjectId,
  pingChatIntegrationRoute,
  updateChatIntegrationRoute,
  withTeamId,
} from "@resolay/schema";
import { and, asc, eq, gt, isNotNull, or, type SQL, sql } from "drizzle-orm";
import { one, type Queryable, type Transaction } from "../../db/client.ts";
import { holdMembership } from "../../db/held-teams.ts";
import { holdCallerRole } from "../../db/locks.ts";
import { projectFor, projectKeyIs } from "../../db/projects.ts";
import {
  chatDelivery,
  chatIntegration,
  chatPing,
  project,
} from "../../db/schema.ts";
import { headSeq, notifyEvents } from "../../events/log.ts";
import { type SecretKey, seal } from "../../secret-box.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorize,
  authorizeHuman,
  type Caller,
} from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";
import { chatTestBucket, spendRequest } from "../rate-limit.ts";
import { registerTeamRoute } from "../team-routes.ts";
import { urlAllowed } from "./webhooks.ts";

type IntegrationRow = typeof chatIntegration.$inferSelect;

function toChatIntegration(row: IntegrationRow): ChatIntegration {
  const integration = ChatIntegration.parse({
    id: row.id,
    target: row.target,
    url: row.urlHint,
    scope:
      row.projectId === null
        ? { kind: "user", userId: row.userId, mentions: row.mentions }
        : {
            kind: "project",
            projectId: row.projectId,
            types: row.types,
          },
    createdById: row.createdById,
    disabledReason: row.disabledReason,
  });
  const { scope } = integration;
  return scope.kind === "project"
    ? { ...integration, scope: withTeamId(scope) }
    : integration;
}

function sealedUrl(secretKey: SecretKey, url: string) {
  return {
    url: seal(secretKey, url),
    urlHint: `${new URL(url).host}…${url.slice(-4)}`,
  };
}

function pageAfter(
  db: Queryable,
  scope: SQL,
  after: string | null,
  limit: number,
) {
  return db
    .select()
    .from(chatIntegration)
    .where(
      and(
        scope,
        after === null
          ? undefined
          : gt(chatIntegration.id, ChatIntegrationId.parse(after)),
      ),
    )
    .orderBy(asc(chatIntegration.id))
    .limit(limit + 1);
}

async function managedBy(
  db: Queryable,
  caller: Caller,
  id: ChatIntegrationId,
  held?: ProjectId[],
): Promise<IntegrationRow | null> {
  const [row] = await db
    .select()
    .from(chatIntegration)
    .where(eq(chatIntegration.id, id));
  if (!row) return null;
  if (row.projectId === null) {
    return row.userId === caller.actor.id ? row : null;
  }
  const lookup = await projectFor(
    db,
    caller,
    eq(project.id, row.projectId),
    "manage",
    held,
  );
  return "problem" in lookup ? null : row;
}

async function holdChatChannel(
  tx: Transaction,
  caller: Caller,
  id: ChatIntegrationId,
): Promise<IntegrationRow | null> {
  const [row] = await tx
    .select({ projectId: chatIntegration.projectId })
    .from(chatIntegration)
    .where(eq(chatIntegration.id, id));
  if (!row) return null;
  const teamIds = row.projectId === null ? [] : [row.projectId];
  const held = await holdMembership(tx, teamIds, caller.actor.id);
  return managedBy(tx, caller, id, held);
}

export function registerChatIntegrationRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, secretKey, egressAllow, now }: AppDependencies,
): void {
  async function insert(
    on: Queryable,
    values: Omit<
      typeof chatIntegration.$inferInsert,
      "url" | "urlHint" | "fanoutSeq"
    > & { url: string },
  ): Promise<ChatIntegration> {
    const row = one(
      await on
        .insert(chatIntegration)
        .values({
          ...values,
          ...sealedUrl(secretKey, values.url),
          fanoutSeq: await headSeq(on),
        })
        .returning(),
    );
    return toChatIntegration(row);
  }

  registerTeamRoute(
    app,
    [listProjectChatIntegrationsRoute, listTeamChatIntegrationsRoute],
    async (c) => {
      const auth = authorize(c, "read");
      if ("denied" in auth) return auth.denied;
      const { limit, cursor } = c.req.valid("query");
      const start = decodeCursor(cursor);
      if (!start.valid)
        return problem(c, "validation", { errors: start.errors });
      const lookup = await projectFor(
        db,
        auth.caller,
        projectKeyIs(c.req.valid("param").key),
        "manage",
      );
      if ("problem" in lookup) return problem(c, lookup.problem);
      const rows = await pageAfter(
        db,
        eq(chatIntegration.projectId, lookup.found.row.id),
        start.after,
        limit,
      );
      return c.json(pageOf(rows, limit, toChatIntegration), 200);
    },
  );

  registerTeamRoute(
    app,
    [createProjectChatIntegrationRoute, createTeamChatIntegrationRoute],
    async (c) => {
      const auth = authorize(c, "tasks:write");
      if ("denied" in auth) return auth.denied;
      const { actor } = auth.caller;
      const request = c.req.valid("json");
      const lookup = await projectFor(
        db,
        auth.caller,
        projectKeyIs(c.req.valid("param").key),
        "manage",
      );
      if ("problem" in lookup) return problem(c, lookup.problem);
      if (!(await urlAllowed(egressAllow, request.url))) {
        return problem(c, "egress-blocked");
      }
      const projectId = lookup.found.row.id;
      const created = await db.transaction(async (tx) => {
        const caller = await holdCallerRole(tx, auth.caller);
        const held = await holdMembership(tx, [projectId], caller.actor.id);
        const managed = await projectFor(
          tx,
          caller,
          eq(project.id, projectId),
          "manage",
          held,
        );
        if ("problem" in managed) return managed;
        return insert(tx, {
          target: request.target,
          url: request.url,
          types: request.types,
          projectId,
          createdById: actor.id,
        });
      });
      if ("problem" in created) return problem(c, created.problem);
      return c.json(created, 201);
    },
  );

  app.openapi(listMyChatIntegrationsRoute, async (c) => {
    const auth = authorizeHuman(c, "read");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await pageAfter(
      db,
      eq(chatIntegration.userId, auth.user.id),
      start.after,
      limit,
    );
    return c.json(pageOf(rows, limit, toChatIntegration), 200);
  });

  app.openapi(createMyChatIntegrationRoute, async (c) => {
    const auth = authorizeHuman(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const request = c.req.valid("json");
    if (!(await urlAllowed(egressAllow, request.url))) {
      return problem(c, "egress-blocked");
    }
    const created = await insert(db, {
      target: request.target,
      url: request.url,
      mentions: request.mentions,
      userId: auth.user.id,
      createdById: auth.user.id,
    });
    return c.json(created, 201);
  });

  app.openapi(updateChatIntegrationRoute, async (c) => {
    const auth = authorize(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const change = c.req.valid("json");
    const found = await managedBy(db, auth.caller, id);
    if (!found) return problem(c, "not-found");
    const kind = found.projectId === null ? "user" : "project";
    const misplaced = kind === "user" ? "types" : "mentions";
    if (change[misplaced] !== undefined) {
      return problem(c, "validation", {
        errors: [
          {
            in: "body" as const,
            pointer: `/${misplaced}`,
            detail: `A ${kind} chat integration has no ${misplaced}.`,
          },
        ],
      });
    }
    if (
      change.url !== undefined &&
      !(await urlAllowed(egressAllow, change.url))
    ) {
      return problem(c, "egress-blocked");
    }
    if (Object.keys(change).length === 0) {
      return c.json(toChatIntegration(found), 200);
    }
    const { url, ...columns } = change;
    const updated = await db.transaction(async (tx) => {
      const caller = await holdCallerRole(tx, auth.caller);
      if (!(await holdChatChannel(tx, caller, id))) return null;
      const [locked] = await tx
        .select({ disabledReason: chatIntegration.disabledReason })
        .from(chatIntegration)
        .where(eq(chatIntegration.id, id))
        .for("update");
      if (!locked) return null;
      const resuming =
        change.disabledReason === null && locked.disabledReason !== null;
      if (resuming) {
        await tx
          .delete(chatDelivery)
          .where(
            and(
              eq(chatDelivery.integrationId, id),
              eq(chatDelivery.state, "pending"),
            ),
          );
        await tx
          .delete(chatPing)
          .where(
            and(eq(chatPing.integrationId, id), eq(chatPing.state, "pending")),
          );
      }
      if (url !== undefined) {
        for (const messages of [chatDelivery, chatPing]) {
          await tx
            .update(messages)
            .set({ nextAttemptAt: sql`now()` })
            .where(
              and(
                eq(messages.integrationId, id),
                eq(messages.state, "pending"),
                or(
                  isNotNull(messages.lastStatus),
                  isNotNull(messages.lastError),
                ),
              ),
            );
        }
      }
      const [row] = await tx
        .update(chatIntegration)
        .set({
          ...columns,
          ...(url === undefined ? {} : sealedUrl(secretKey, url)),
          ...(resuming ? { fanoutSeq: await headSeq(tx) } : {}),
        })
        .where(eq(chatIntegration.id, id))
        .returning();
      return row ?? null;
    });
    if (!updated) return problem(c, "not-found");
    return c.json(toChatIntegration(updated), 200);
  });

  app.openapi(deleteChatIntegrationRoute, async (c) => {
    const auth = authorize(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const deleted = await db.transaction(async (tx) => {
      const caller = await holdCallerRole(tx, auth.caller);
      if (!(await holdChatChannel(tx, caller, id))) return false;
      await tx.delete(chatIntegration).where(eq(chatIntegration.id, id));
      return true;
    });
    if (!deleted) return problem(c, "not-found");
    return c.body(null, 204);
  });

  app.openapi(pingChatIntegrationRoute, async (c) => {
    const auth = authorize(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const unsent = await db.transaction(async (tx) => {
      const caller = await holdCallerRole(tx, auth.caller);
      const channel = await holdChatChannel(tx, caller, id);
      if (!channel) return problem(c, "not-found");
      const [locked] = await tx
        .select({ disabledReason: chatIntegration.disabledReason })
        .from(chatIntegration)
        .where(eq(chatIntegration.id, id))
        .for("key share");
      if (!locked) return problem(c, "not-found");
      if (locked.disabledReason !== null) return c.body(null, 202);
      const bucket = chatTestBucket(auth.caller.actor.id);
      const spend = await spendRequest(tx, bucket, now());
      if (!spend.allowed) {
        c.header("retry-after", String(spend.retryAfterSeconds));
        return problem(c, "rate-limited");
      }
      await tx.insert(chatPing).values({
        integrationId: id,
        teamCutoff: channel.projectId
          ? sql`(SELECT skip_delivery_through_seq FROM ${project} WHERE id = ${channel.projectId})`
          : 0,
      });
      return null;
    });
    if (unsent) return unsent;
    await notifyEvents(db);
    return c.body(null, 202);
  });
}
