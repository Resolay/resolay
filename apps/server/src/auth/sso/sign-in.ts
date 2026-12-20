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
import { inviteUnexpiredNow } from "../../db/invites.ts";
import { lockIdentitySubject, lockUserAccounts } from "../../db/locks.ts";
import { actor, appUser, invite, userIdentity } from "../../db/schema.ts";
import { createUser } from "../../db/users.ts";
import { actorCreated } from "../../events/actor-events.ts";
import { transactWithEvents, type WriteWithEvents } from "../../events/log.ts";
import { audit } from "../audit.ts";
import { type ClientInfo, holdSessionOf, startSession } from "../sessions.ts";
import { consumeFlow, type SsoFlowId } from "./flows.ts";
import {
  bindingOf,
  holdProvider,
  type Provider,
  type ProviderBinding,
  providerById,
} from "./providers.ts";
import {
  type Account,
  type Resolution,
  resolveAccount,
  type SsoClaims,
} from "./resolve.ts";

export type FlowIntent =
  | { kind: "sign-in" }
  | { kind: "link"; userId: ActorId };

export type CompletionIntent =
  | { kind: "sign-in" }
  | { kind: "link"; userId: ActorId; sessionHash: string | null };

export type SsoRequest = {
  provider: ProviderBinding;
  flowId: SsoFlowId | null;
  claims: SsoClaims;
  intent: CompletionIntent;
  client: ClientInfo;
};

export type SsoOutcome =
  | { outcome: "signed-in"; userId: ActorId; sessionId: string }
  | { outcome: "linked"; userId: ActorId }
  | { outcome: "denied"; reason: SsoDenyReason }
  | { outcome: "flow-used" }
  | { outcome: "provider-changed" };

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
  { provider, claims }: Pick<SsoRequest, "provider" | "claims">,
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

async function pendingInviteFor(
  tx: Transaction,
  email: Email | null,
  { lock = false } = {},
) {
  if (email === null) return null;
  const pending = tx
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
    .limit(1);
  const [row] = lock ? await pending.for("update") : await pending;
  if (!row || !(await inviteUnexpiredNow(tx, row.id))) return null;
  return { id: InviteId.parse(row.id), role: row.role };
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

function recordAttempt(
  tx: Transaction,
  { intent, provider, claims, client }: SsoRequest,
  result: { outcome: "success"; actorId: ActorId } | { outcome: "denied" },
  userId: ActorId | null,
  detail: Record<string, unknown>,
  providerId: IdentityProviderId | null = provider.id,
) {
  return audit(tx, {
    action: intent.kind === "link" ? "ssoLink" : "ssoLogin",
    ...result,
    userId,
    providerId,
    client,
    detail: { subject: claims.subject, email: claims.email, ...detail },
  });
}

async function deny(
  tx: Transaction,
  request: SsoRequest,
  reason: SsoDenyReason,
  userId: ActorId | null,
  providerId?: IdentityProviderId | null,
): Promise<SsoOutcome> {
  await recordAttempt(
    tx,
    request,
    { outcome: "denied" },
    userId,
    { reason },
    providerId,
  );
  return { outcome: "denied", reason };
}

function noEvents(result: SsoOutcome): WriteWithEvents<SsoOutcome> {
  return { result, events: [] };
}

async function apply(
  tx: Transaction,
  decision: Resolution,
  request: SsoRequest,
): Promise<WriteWithEvents<SsoOutcome>> {
  const { provider, claims, client } = request;
  const record = (
    result: { outcome: "success"; actorId: ActorId },
    userId: ActorId,
    detail: Record<string, unknown>,
  ) => recordAttempt(tx, request, result, userId, detail);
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
  const denied = (reason: SsoDenyReason, userId: ActorId | null) =>
    deny(tx, request, reason, userId);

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

class AccountsChangedBeforeLock extends Error {}

const completionAttempts = 3;

type AccountRows = {
  identityOwner: Account | null;
  emailOwner: Account | null;
  caller: Account | null;
};

async function accountRows(
  tx: Transaction,
  request: SsoRequest,
): Promise<AccountRows> {
  const { intent, claims } = request;
  return {
    identityOwner: await accountOfIdentity(tx, request),
    emailOwner: await accountWithEmail(tx, claims.email),
    caller:
      intent.kind === "link" ? await accountById(tx, intent.userId) : null,
  };
}

function decide(
  provider: Pick<Provider, "emailTrust" | "jit">,
  claims: SsoClaims,
  rows: AccountRows,
  pendingInvite: Awaited<ReturnType<typeof pendingInviteFor>>,
): Resolution {
  return resolveAccount({
    intent: rows.caller
      ? { kind: "link", caller: rows.caller }
      : { kind: "sign-in" },
    provider,
    claims,
    identityOwner: rows.identityOwner,
    emailOwner: rows.emailOwner,
    pendingInvite,
  });
}

function accountOf(decision: Resolution): ActorId | null {
  return "userId" in decision ? decision.userId : null;
}

async function stillHolds(
  tx: Transaction,
  first: Resolution,
  locked: AccountRows,
  current: Resolution,
): Promise<Resolution> {
  if (first.kind !== "known-identity" && first.kind !== "link-by-email") {
    return current;
  }
  const { userId } = first;
  const account = await accountById(tx, userId);
  const decision: Resolution =
    first.kind === "link-by-email" && locked.identityOwner?.id === userId
      ? { kind: "known-identity", userId }
      : first;
  const refusal = account.breakGlass
    ? "password-only"
    : !account.active
      ? "deactivated"
      : decision.kind === "link-by-email" && account.role === "admin"
        ? "link-from-settings"
        : null;
  return refusal ? { kind: "deny", reason: refusal, userId } : decision;
}

async function completeUnderLocks(
  tx: Transaction,
  request: SsoRequest,
): Promise<WriteWithEvents<SsoOutcome>> {
  const { intent, claims } = request;
  if (
    request.flowId !== null &&
    !(await consumeFlow(tx, request.flowId, request.provider.id))
  ) {
    return noEvents({ outcome: "flow-used" });
  }
  const startedBy = intent.kind === "link" ? intent.userId : null;
  const seenProvider = await providerById(tx, request.provider.id);
  const before = await accountRows(tx, request);
  const first = seenProvider
    ? decide(
        seenProvider,
        claims,
        before,
        await pendingInviteFor(tx, claims.email),
      )
    : null;
  const decidedFor = (first && accountOf(first)) ?? startedBy;
  const provider = await holdProvider(tx, request.provider.id);
  if (!first || !provider) {
    return noEvents(
      await deny(tx, request, "provider-disabled", decidedFor, null),
    );
  }
  if (!provider.enabled) {
    return noEvents(await deny(tx, request, "provider-disabled", decidedFor));
  }
  if (bindingOf(provider).issuer !== request.provider.issuer) {
    await recordAttempt(tx, request, { outcome: "denied" }, decidedFor, {
      reason: "provider-changed",
    });
    return noEvents({ outcome: "provider-changed" });
  }
  const involved = [before.identityOwner, before.emailOwner, before.caller];
  const locked = [
    ...new Set(involved.flatMap((account) => (account ? [account.id] : []))),
  ];
  await lockUserAccounts(tx, locked, "share");
  const sessionHeld =
    intent.kind === "sign-in" ||
    intent.sessionHash === null ||
    (await holdSessionOf(tx, intent.sessionHash, intent.userId));
  if (!sessionHeld) {
    return noEvents(await deny(tx, request, "session-changed", startedBy));
  }
  await lockIdentitySubject(tx, provider.id, claims.subject);
  const after = await accountRows(tx, request);
  const unlocked = [after.identityOwner, after.emailOwner, after.caller].some(
    (account) => account !== null && !locked.includes(account.id),
  );
  if (unlocked) throw new AccountsChangedBeforeLock();
  const current = decide(
    provider,
    claims,
    after,
    await pendingInviteFor(tx, claims.email, { lock: true }),
  );
  return apply(tx, await stillHolds(tx, first, after, current), request);
}

export async function completeSso(
  db: Database,
  request: SsoRequest,
): Promise<SsoOutcome> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const { result } = await transactWithEvents(db, (tx) =>
        completeUnderLocks(tx, request),
      );
      return result;
    } catch (error) {
      const retry =
        error instanceof AccountsChangedBeforeLock &&
        attempt < completionAttempts;
      if (!retry) throw error;
    }
  }
}
