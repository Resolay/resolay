import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  type AcceptInvite,
  acceptInviteRoute,
  acceptInviteWithTokenRoute,
  createInviteRoute,
  deleteInviteRoute,
  getAuthPolicyRoute,
  getInviteRoute,
  Invite,
  listInvitesRoute,
  listUsersRoute,
  previewInviteRoute,
  type User,
  updateAuthPolicyRoute,
  updateUserRoute,
} from "@resolay/schema";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import type { Context } from "hono";
import { audit } from "../../auth/audit.ts";
import { endAgentGrants } from "../../auth/oauth/grant-access.ts";
import { hashPassword, randomUrlToken, sha256 } from "../../auth/secrets.ts";
import { type StartedSession, startSession } from "../../auth/sessions.ts";
import {
  applyPasswordSignIn,
  authPolicyOf,
  holdPasswordSignIn,
  lockPasswordSignIn,
  noProviderEnabled,
  ownerNotLinked,
  passwordSignInOf,
} from "../../auth/sign-in-paths.ts";
import {
  one,
  type Queryable,
  readSnapshot,
  type Transaction,
} from "../../db/client.ts";
import { deactivateActor } from "../../db/deactivation.ts";
import { inviteUnexpiredNow } from "../../db/invites.ts";
import {
  lockActor,
  lockNotificationFanOut,
  lockUserAccount,
} from "../../db/locks.ts";
import { skipEmailNotYetSent } from "../../db/notifications.ts";
import {
  actor,
  appUser,
  invite,
  oauthGrant,
  userTotp,
} from "../../db/schema.ts";
import { lockWindowKey } from "../../db/sliding-window.ts";
import {
  createUser,
  findUserRow,
  toUser,
  userColumns,
  usersQuery,
} from "../../db/users.ts";
import { actorChanged, actorCreated } from "../../events/actor-events.ts";
import { transactWithEvents } from "../../events/log.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorizeHuman,
  authorizeOwner,
  clientInfo,
  holdOwner,
  holdScope,
  sessionHashOfCaller,
  setSignInCookies,
} from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";

const inviteLifetimeDays = 7;
const inviteLifetime = sql`now() + make_interval(days => ${inviteLifetimeDays})`;

type InviteRow = typeof invite.$inferSelect;

type AcceptOutcome =
  | { outcome: "accepted"; user: User; session: StartedSession }
  | {
      outcome:
        | "not-found"
        | "handle-taken"
        | "email-taken"
        | "local-login-disabled";
    };

function toInvite(row: InviteRow): Invite {
  return Invite.parse({
    ...row,
    createdById: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  });
}

const pendingInvite = and(
  isNull(invite.acceptedAt),
  gt(invite.expiresAt, sql`now()`),
);

function pendingInviteByToken(db: Queryable, token: string) {
  return db
    .select()
    .from(invite)
    .where(and(eq(invite.tokenHash, sha256(token)), pendingInvite));
}

export function registerUserRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, publicUrl }: AppDependencies,
): void {
  app.openapi(listInvitesRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await db
      .select()
      .from(invite)
      .where(
        and(
          pendingInvite,
          start.after ? gt(invite.id, start.after) : undefined,
        ),
      )
      .orderBy(asc(invite.id))
      .limit(limit + 1);
    return c.json(pageOf(rows, limit, toInvite), 200);
  });

  app.openapi(createInviteRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { email, role } = c.req.valid("json");
    const [existing] = await db
      .select({ id: appUser.actorId })
      .from(appUser)
      .where(eq(appUser.email, email));
    if (existing) return problem(c, "email-taken");
    const token = randomUrlToken();
    const row = await db.transaction(async (tx) => {
      await holdScope(tx, auth.caller);
      return one(
        await tx
          .insert(invite)
          .values({
            email,
            role,
            tokenHash: sha256(token),
            createdBy: auth.user.id,
            expiresAt: inviteLifetime,
          })
          .returning(),
      );
    });
    const url = new URL(`/invite#token=${token}`, publicUrl).toString();
    return c.json({ ...toInvite(row), url }, 201);
  });

  app.openapi(deleteInviteRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const deleted = await db.transaction(async (tx) => {
      await holdScope(tx, auth.caller);
      return tx
        .delete(invite)
        .where(and(eq(invite.id, id), isNull(invite.acceptedAt)))
        .returning({ id: invite.id });
    });
    if (deleted.length === 0) return problem(c, "not-found");
    return c.body(null, 204);
  });

  const previewInvite = async (c: Context<AppEnv>, token: string) => {
    const [[row], passwordSignIn] = await Promise.all([
      pendingInviteByToken(db, token),
      passwordSignInOf(db),
    ]);
    if (!row) return problem(c, "not-found");
    const { email, role, expiresAt } = toInvite(row);
    return c.json({ email, role, expiresAt, passwordSignIn }, 200);
  };
  app.openapi(getInviteRoute, (c) =>
    previewInvite(c, c.req.valid("param").token),
  );
  app.openapi(previewInviteRoute, (c) =>
    previewInvite(c, c.req.valid("json").token),
  );

  const acceptInvite = async (
    c: Context<AppEnv>,
    token: string,
    account: AcceptInvite,
  ) => {
    const client = clientInfo(c);
    const { result } = await transactWithEvents<AcceptOutcome>(
      db,
      async (tx) => {
        const passwordSignIn = await holdPasswordSignIn(tx);
        const [row] = await pendingInviteByToken(tx, token).for("update");
        if (!row) return { result: { outcome: "not-found" }, events: [] };
        await lockWindowKey(tx, `invite-accept:handle:${account.handle}`);
        await lockWindowKey(tx, `invite-accept:email:${row.email}`);
        if (!(await inviteUnexpiredNow(tx, row.id))) {
          return { result: { outcome: "not-found" }, events: [] };
        }
        if (!passwordSignIn) {
          return { result: { outcome: "local-login-disabled" }, events: [] };
        }
        const [handleTaken] = await tx
          .select({ id: actor.id })
          .from(actor)
          .where(eq(actor.handle, account.handle));
        if (handleTaken)
          return { result: { outcome: "handle-taken" }, events: [] };
        const [emailTaken] = await tx
          .select({ id: appUser.actorId })
          .from(appUser)
          .where(eq(appUser.email, row.email));
        if (emailTaken)
          return { result: { outcome: "email-taken" }, events: [] };
        const passwordHash = await hashPassword(account.password);
        const created = await createUser(tx, {
          ...account,
          email: row.email,
          emailTrusted: true,
          role: row.role,
          owner: false,
          passwordHash,
          breakGlass: false,
        });
        if (!created.created) {
          return { result: { outcome: created.conflict }, events: [] };
        }
        await tx
          .update(invite)
          .set({ acceptedAt: sql`now()` })
          .where(eq(invite.id, row.id));
        await audit(tx, {
          action: "inviteAccept",
          outcome: "success",
          actorId: created.user.id,
          userId: created.user.id,
          client,
          detail: { inviteId: row.id },
        });
        const session = await startSession(
          tx,
          created.user.id,
          client,
          "password",
          sessionHashOfCaller(c),
        );
        return {
          result: { outcome: "accepted", user: created.user, session },
          events: [actorCreated(created.user, created.user)],
        };
      },
    );
    if (result.outcome !== "accepted") return problem(c, result.outcome);
    setSignInCookies(c, result.session, publicUrl);
    return c.json(result.user, 201);
  };
  app.openapi(acceptInviteRoute, (c) =>
    acceptInvite(c, c.req.valid("param").token, c.req.valid("json")),
  );
  app.openapi(acceptInviteWithTokenRoute, (c) => {
    const { token, ...account } = c.req.valid("json");
    return acceptInvite(c, token, account);
  });

  app.openapi(listUsersRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await db
      .select({
        ...userColumns,
        totpEnabled: sql<boolean>`${userTotp.userId} IS NOT NULL`,
      })
      .from(appUser)
      .innerJoin(actor, eq(actor.id, appUser.actorId))
      .leftJoin(userTotp, eq(userTotp.userId, appUser.actorId))
      .where(start.after ? gt(actor.id, start.after) : undefined)
      .orderBy(asc(actor.id))
      .limit(limit + 1);
    return c.json(
      pageOf(rows, limit, ({ totpEnabled, ...row }) => ({
        ...toUser(row),
        totpEnabled,
      })),
      200,
    );
  });

  app.openapi(updateUserRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const change = c.req.valid("json");
    const { result } = await transactWithEvents<
      | {
          outcome:
            | "not-found"
            | "forbidden"
            | "workspace-owner-required"
            | "break-glass-protected";
        }
      | { outcome: "updated"; user: User }
    >(db, async (tx) => {
      if (change.deactivated === false) await lockNotificationFanOut(tx);
      const targetFirst = id.toLowerCase() <= auth.user.id;
      if (targetFirst) await lockUserAccount(tx, id, "change");
      const caller = await holdScope(tx, auth.caller);
      if (!targetFirst) await lockUserAccount(tx, id, "change");
      await lockActor(tx, id, "change");
      const row = await findUserRow(tx, id);
      if (!row) return { result: { outcome: "not-found" }, events: [] };
      const role =
        change.workspaceRole ??
        (change.role === "admin" && row.owner ? "owner" : change.role);
      if ((row.owner || role === "owner") && !caller.owner) {
        return { result: { outcome: "workspace-owner-required" }, events: [] };
      }
      const target = toUser(row);
      const changesOwnRoleOrSuspension =
        target.id === auth.user.id &&
        (role !== undefined || change.deactivated !== undefined);
      if (changesOwnRoleOrSuspension) {
        return { result: { outcome: "forbidden" }, events: [] };
      }
      if (target.breakGlass) {
        return { result: { outcome: "break-glass-protected" }, events: [] };
      }
      if (role !== undefined) {
        await tx
          .update(appUser)
          .set({
            role: role === "member" ? "member" : "admin",
            owner: role === "owner",
          })
          .where(eq(appUser.actorId, id));
      }
      const ending = { by: auth.user.id, from: clientInfo(c) };
      if (
        (role === "member" || (role === "admin" && row.owner)) &&
        change.deactivated !== true
      ) {
        await endAgentGrants(tx, eq(oauthGrant.userId, id), {
          ...ending,
          reason: "approver-lost-admin",
        });
      }
      const returned =
        change.deactivated === true
          ? await deactivateActor(tx, target, ending)
          : [];
      if (change.deactivated === false) {
        await tx
          .update(actor)
          .set({ deactivatedAt: null })
          .where(eq(actor.id, id));
        if (target.deactivatedAt !== null) {
          await skipEmailNotYetSent(tx, { userId: id });
        }
      }
      await audit(tx, {
        action: "userUpdate",
        outcome: "success",
        actorId: auth.user.id,
        userId: id,
        client: clientInfo(c),
        detail: change,
      });
      const after = toUser(one(await usersQuery(tx).where(eq(actor.id, id))));
      return {
        result: { outcome: "updated", user: after },
        events: [...actorChanged(auth.user, target, after), ...returned],
      };
    });
    if (result.outcome !== "updated") return problem(c, result.outcome);
    return c.json(result.user, 200);
  });

  const authPolicy = (tx: Transaction, c: Context<AppEnv>) => {
    const credential = c.get("caller")?.credential;
    return authPolicyOf(
      tx,
      credential?.kind === "session" ? credential.sessionId : null,
    );
  };

  app.openapi(getAuthPolicyRoute, async (c) => {
    const auth = authorizeOwner(c);
    if ("denied" in auth) return auth.denied;
    return c.json(
      await db.transaction((tx) => authPolicy(tx, c), readSnapshot),
      200,
    );
  });

  app.openapi(updateAuthPolicyRoute, async (c) => {
    const auth = authorizeOwner(c);
    if ("denied" in auth) return auth.denied;
    const { passwordSignIn } = c.req.valid("json");
    const settings = await db.transaction(async (tx) => {
      const change = {
        from: await lockPasswordSignIn(tx),
        to: passwordSignIn,
      };
      await holdOwner(tx, auth.caller);
      const sessionsEnded = await applyPasswordSignIn(tx, change, {
        userId: auth.user.id,
        client: clientInfo(c),
      });
      return typeof sessionsEnded === "string"
        ? sessionsEnded
        : { ...(await authPolicy(tx, c)), sessionsEnded };
    });
    if (settings === "sign-in-lockout") {
      return problem(c, "sign-in-lockout", { detail: noProviderEnabled });
    }
    if (settings === "owner-not-linked") {
      return problem(c, "sign-in-lockout", { detail: ownerNotLinked });
    }
    return c.json(settings, 200);
  });
}
