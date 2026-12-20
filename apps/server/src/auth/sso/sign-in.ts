import { randomBytes } from "node:crypto";
import {
  ActorId,
  type Email,
  Handle,
  type IdentityProviderId,
  InviteId,
  type SsoDenyReason,
  type User,
  type WorkspaceRole,
} from "@resolay/schema";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import type { Database, Transaction } from "../../db/client.ts";
import { lockUserAccount } from "../../db/locks.ts";
import {
  actor,
  appUser,
  identityProvider,
  invite,
  userIdentity,
} from "../../db/schema.ts";
import { createUser } from "../../db/users.ts";
import { actorCreated } from "../../events/actor-events.ts";
import { transactWithEvents, type WriteWithEvents } from "../../events/log.ts";
import { audit } from "../audit.ts";
import { type ClientInfo, startSession } from "../sessions.ts";
import type { OidcProvider } from "./providers.ts";
import {
  type Account,
  type Resolution,
  resolveAccount,
  type SsoClaims,
  type SsoIntent,
} from "./resolve.ts";

export type FlowIntent =
  | { kind: "sign-in" }
  | { kind: "link"; userId: ActorId };

export type SsoProvider = Pick<
  OidcProvider,
  "id" | "slug" | "emailTrust" | "jit"
>;

export type SsoRequest = {
  provider: SsoProvider;
  claims: SsoClaims;
  intent: FlowIntent;
  client: ClientInfo;
};

export type SsoOutcome =
  | { outcome: "signed-in"; userId: ActorId; sessionId: string }
  | { outcome: "linked"; userId: ActorId }
  | { outcome: "denied"; reason: SsoDenyReason };

const accountColumns = {
  id: actor.id,
  role: appUser.role,
  breakGlass: appUser.breakGlass,
  deactivatedAt: actor.deactivatedAt,
};

function toAccount(row: {
  id: string;
  role: WorkspaceRole;
  breakGlass: boolean;
  deactivatedAt: Date | null;
}): Account {
  return {
    id: ActorId.parse(row.id),
    role: row.role,
    breakGlass: row.breakGlass,
    active: row.deactivatedAt === null,
  };
}

function accounts(tx: Transaction) {
  return tx
    .select(accountColumns)
    .from(appUser)
    .innerJoin(actor, eq(actor.id, appUser.actorId));
}

async function accountOfIdentity(
  tx: Transaction,
  { provider, claims }: SsoRequest,
): Promise<Account | null> {
  const [row] = await accounts(tx)
    .innerJoin(userIdentity, eq(userIdentity.userId, appUser.actorId))
    .where(
      and(
        eq(userIdentity.providerId, provider.id),
        eq(userIdentity.subject, claims.subject),
      ),
    );
  return row ? toAccount(row) : null;
}

async function accountWithEmail(
  tx: Transaction,
  email: Email | null,
): Promise<Account | null> {
  if (email === null) return null;
  const [row] = await accounts(tx).where(eq(appUser.email, email));
  return row ? toAccount(row) : null;
}

async function accountById(tx: Transaction, id: ActorId): Promise<Account> {
  const [row] = await accounts(tx).where(eq(actor.id, id));
  if (!row) throw new Error(`No user ${id}`);
  return toAccount(row);
}

async function pendingInviteFor(tx: Transaction, email: Email | null) {
  if (email === null) return null;
  const [row] = await tx
    .select({ id: invite.id, role: invite.role })
    .from(invite)
    .where(
      and(
        eq(invite.email, email),
        isNull(invite.acceptedAt),
        gt(invite.expiresAt, sql`now()`),
      ),
    )
    .orderBy(desc(invite.createdAt))
    .limit(1)
    .for("update");
  return row ? { id: InviteId.parse(row.id), role: row.role } : null;
}

function handleFrom(raw: string | null): Handle | null {
  if (raw === null) return null;
  const candidate = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, 39);
  const parsed = Handle.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function localPart(email: Email): string {
  return email.slice(0, email.lastIndexOf("@"));
}

export function handleCandidates(claims: SsoClaims, email: Email): Handle[] {
  const base =
    handleFrom(claims.username) ?? handleFrom(localPart(email)) ?? "user";
  const withSuffix = (suffix: string) =>
    Handle.parse(`${base.slice(0, 38 - suffix.length)}-${suffix}`);
  return [
    Handle.parse(base),
    ...Array.from({ length: 49 }, (_, index) => withSuffix(String(index + 2))),
    withSuffix(randomBytes(4).toString("hex")),
  ];
}

async function createSsoUser(
  tx: Transaction,
  claims: SsoClaims,
  email: Email,
  role: WorkspaceRole,
): Promise<User | null> {
  const displayName = (claims.name ?? claims.username ?? localPart(email))
    .trim()
    .slice(0, 100);
  for (const handle of handleCandidates(claims, email)) {
    const created = await createUser(tx, {
      email,
      handle,
      displayName,
      role,
      passwordHash: null,
      breakGlass: false,
    });
    if (created.created) return created.user;
    if (created.conflict === "email-taken") return null;
  }
  throw new Error(`No free handle for ${email}`);
}

async function apply(
  tx: Transaction,
  initialDecision: Resolution,
  request: SsoRequest,
): Promise<WriteWithEvents<SsoOutcome>> {
  const { provider, claims, client } = request;
  let decision = initialDecision;
  const record = (
    result: { outcome: "success"; actorId: ActorId } | { outcome: "denied" },
    userId: ActorId | null,
    detail: Record<string, unknown>,
    providerId: IdentityProviderId | null = provider.id,
  ) =>
    audit(tx, {
      action: request.intent.kind === "link" ? "ssoLink" : "ssoLogin",
      ...result,
      userId,
      providerId,
      client,
      detail: { subject: claims.subject, email: claims.email, ...detail },
    });
  const link = async (
    userId: ActorId,
    signingIn: boolean,
  ): Promise<SsoDenyReason | null> => {
    const [inserted] = await tx
      .insert(userIdentity)
      .values({
        userId,
        providerId: provider.id,
        subject: claims.subject,
        emailAtLink: claims.email,
        lastLoginAt: signingIn ? sql`now()` : null,
      })
      .onConflictDoNothing()
      .returning({ id: userIdentity.id });
    if (inserted) return null;
    const owner = await accountOfIdentity(tx, request);
    if (owner?.id === userId) return null;
    return owner ? "identity-in-use" : "provider-already-linked";
  };
  const signIn = async (userId: ActorId): Promise<SsoOutcome> => {
    const sessionId = await startSession(tx, userId, client);
    await record({ outcome: "success", actorId: userId }, userId, {
      decision: decision.kind,
    });
    return { outcome: "signed-in", userId, sessionId };
  };
  const denied = async (
    reason: SsoDenyReason,
    userId: ActorId | null,
    providerId?: IdentityProviderId | null,
  ): Promise<SsoOutcome> => {
    await record({ outcome: "denied" }, userId, { reason }, providerId);
    return { outcome: "denied", reason };
  };

  const noEvents = (result: SsoOutcome): WriteWithEvents<SsoOutcome> => ({
    result,
    events: [],
  });

  if (decision.kind === "link-by-email") {
    const [lockedProvider] = await tx
      .select({ id: identityProvider.id })
      .from(identityProvider)
      .where(eq(identityProvider.id, provider.id))
      .for("key share");
    if (!lockedProvider) {
      return noEvents(await denied("provider-disabled", decision.userId, null));
    }
  }
  if (decision.kind === "known-identity" || decision.kind === "link-by-email") {
    const { userId } = decision;
    await lockUserAccount(tx, userId);
    const account = await accountById(tx, userId);
    if (
      decision.kind === "link-by-email" &&
      (await accountOfIdentity(tx, request))?.id === userId
    ) {
      decision = { kind: "known-identity", userId };
    }
    const refusal = account.breakGlass
      ? "password-only"
      : !account.active
        ? "deactivated"
        : decision.kind === "link-by-email" && account.role === "admin"
          ? "link-from-settings"
          : null;
    if (refusal) return noEvents(await denied(refusal, userId));
  }

  switch (decision.kind) {
    case "deny":
      return noEvents(await denied(decision.reason, decision.userId));
    case "known-identity": {
      const [linked] = await tx
        .update(userIdentity)
        .set({ lastLoginAt: sql`now()` })
        .where(
          and(
            eq(userIdentity.providerId, provider.id),
            eq(userIdentity.subject, claims.subject),
            eq(userIdentity.userId, decision.userId),
          ),
        )
        .returning({ id: userIdentity.id });
      if (!linked)
        return noEvents(await denied("response-refused", decision.userId));
      return noEvents(await signIn(decision.userId));
    }
    case "link-by-email": {
      const refused = await link(decision.userId, true);
      if (refused) return noEvents(await denied(refused, decision.userId));
      return noEvents(await signIn(decision.userId));
    }
    case "accept-invite":
    case "provision": {
      const role = decision.kind === "accept-invite" ? decision.role : "member";
      const user = await createSsoUser(tx, claims, decision.email, role);
      if (!user) return noEvents(await denied("email-in-use", null));
      if (decision.kind === "accept-invite") {
        await tx
          .update(invite)
          .set({ acceptedAt: sql`now()` })
          .where(eq(invite.id, decision.inviteId));
      }
      const refused = await link(user.id, true);
      if (refused) throw new Error(`A new account's identity was ${refused}`);
      return {
        result: await signIn(user.id),
        events: [actorCreated(user, user)],
      };
    }
    case "link-to-caller": {
      const refused = await link(decision.userId, false);
      if (refused) return noEvents(await denied(refused, decision.userId));
      await record(
        { outcome: "success", actorId: decision.userId },
        decision.userId,
        { decision: decision.kind },
      );
      return noEvents({ outcome: "linked", userId: decision.userId });
    }
  }
}

export async function completeSso(
  db: Database,
  request: SsoRequest,
): Promise<SsoOutcome> {
  const { result } = await transactWithEvents(db, async (tx) => {
    const intent: SsoIntent =
      request.intent.kind === "link"
        ? { kind: "link", caller: await accountById(tx, request.intent.userId) }
        : { kind: "sign-in" };
    const decision = resolveAccount({
      intent,
      provider: request.provider,
      claims: request.claims,
      identityOwner: await accountOfIdentity(tx, request),
      emailOwner: await accountWithEmail(tx, request.claims.email),
      pendingInvite: await pendingInviteFor(tx, request.claims.email),
    });
    return apply(tx, decision, request);
  });
  return result;
}
