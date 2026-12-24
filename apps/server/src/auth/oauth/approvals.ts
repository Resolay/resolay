import {
  OAuthAccess,
  type OAuthClientApproval,
  type OAuthClientDocumentPreview,
} from "@resolay/schema";
import { and, desc, eq, max, sql } from "drizzle-orm";
import { z } from "zod";
import { one, type Queryable, type Transaction } from "../../db/client.ts";
import { toActorSummary } from "../../db/projects.ts";
import {
  actor,
  oauthClient,
  oauthClientApproval,
  oauthGrant,
} from "../../db/schema.ts";
import type { EgressAllowList } from "../../events/egress.ts";
import { open, type SecretKey, seal } from "../../secret-box.ts";
import { audit } from "../audit.ts";
import {
  consentLifetimeMinutes,
  madeIn,
  type SignedIn,
} from "./authorization.ts";
import { clientRefOf, fetchDocument } from "./clients.ts";
import {
  applyMaximumAccessChange,
  describeConnections,
  holdClientGrants,
  liveConnections,
  liveGrant,
  narrowGrants,
} from "./grant-access.ts";
import { type OAuthAdmin, readApproval } from "./policy.ts";
import {
  isRegisteredRedirectUri,
  redirectUriHasCredentials,
} from "./redirect-uri.ts";

type ApprovalAdmin = OAuthAdmin & SignedIn;

const SealedPreview = z.object({
  userId: z.string(),
  sessionHash: z.string(),
  clientId: z.string(),
  name: z.string(),
  redirectUris: z
    .array(z.string().refine((uri) => !redirectUriHasCredentials(uri)))
    .min(1)
    .max(20),
  approvedAt: z.string().nullable(),
  disabledAt: z.string().nullable(),
  maximumAccess: OAuthAccess.optional(),
  expiresAt: z.number(),
});

type Preview = z.infer<typeof SealedPreview>;

function urisAbsentFrom(uris: readonly string[], listed: readonly string[]) {
  return uris.filter((uri) => !isRegisteredRedirectUri(listed, uri));
}

function grantsOutside<T extends { redirectUri: string | null }>(
  grants: readonly T[],
  redirectUris: readonly string[],
): T[] {
  return grants.filter(
    ({ redirectUri }) =>
      redirectUri === null ||
      !isRegisteredRedirectUri(redirectUris, redirectUri),
  );
}

function connectionsOf(grants: readonly { userId: string }[]) {
  return {
    grants: grants.length,
    people: new Set(grants.map(({ userId }) => userId)).size,
  };
}

function approvalMatches(
  approval: Awaited<ReturnType<typeof readApproval>>,
  { name, redirectUris }: Pick<Preview, "name" | "redirectUris">,
) {
  return (
    approval?.disabledAt === null &&
    approval.name === name &&
    approval.redirectUris.length === redirectUris.length &&
    approval.redirectUris.every((uri, index) => uri === redirectUris[index])
  );
}

export const invalidDocumentUrl =
  "Enter the exact https URL the app uses as its client ID: with a path, without a query or fragment, and with a lowercase host and no default port.";

export async function previewApproval(
  db: Queryable,
  clientId: string,
  admin: SignedIn,
  {
    secretKey,
    egressAllow,
    now,
  }: { secretKey: SecretKey; egressAllow: EgressAllowList; now: () => Date },
): Promise<
  OAuthClientDocumentPreview | { invalid: string } | { detail: string }
> {
  if (clientRefOf(clientId)?.kind !== "document")
    return { invalid: invalidDocumentUrl };
  const previous = await readApproval(db, clientId);
  const document = await fetchDocument(clientId, egressAllow, {
    rejectRedirectCredentials: true,
  });
  if ("detail" in document || "invalid" in document) return document;
  const { name, redirectUris } = document;
  const grants = approvalMatches(previous, document)
    ? []
    : await db
        .select({
          userId: oauthGrant.userId,
          redirectUri: oauthGrant.redirectUri,
        })
        .from(oauthGrant)
        .where(and(eq(oauthGrant.clientId, clientId), liveGrant));
  const preview: Preview = {
    userId: admin.userId,
    sessionHash: admin.sessionHash,
    clientId,
    name,
    redirectUris,
    approvedAt: previous?.approvedAt ?? null,
    disabledAt: previous?.disabledVersion ?? null,
    maximumAccess: previous?.maximumAccess,
    expiresAt: now().getTime() + consentLifetimeMinutes * 60 * 1000,
  };
  return {
    clientId,
    name,
    host: new URL(clientId).host,
    redirectUris,
    preview: seal(secretKey, JSON.stringify(preview)).toString("base64url"),
    added: previous ? urisAbsentFrom(redirectUris, previous.redirectUris) : [],
    dropped: previous
      ? urisAbsentFrom(previous.redirectUris, redirectUris)
      : [],
    grantsEnding: connectionsOf(grantsOutside(grants, redirectUris)),
    connections: describeConnections(one(await liveConnections(db, clientId))),
    maximumAccess: previous?.maximumAccess ?? "full",
  };
}

function openPreview(key: SecretKey, sealed: string): Preview | null {
  try {
    const bytes = Buffer.from(sealed, "base64url");
    if (bytes.toString("base64url") !== sealed) return null;
    const preview = SealedPreview.safeParse(JSON.parse(open(key, bytes)));
    return preview.success ? preview.data : null;
  } catch {
    return null;
  }
}

function approvalsQuery(db: Queryable) {
  const connections = liveConnections(db, oauthClientApproval.clientId).as(
    "connections",
  );
  const lastUsedAt = db
    .select({ at: max(oauthGrant.lastUsedAt) })
    .from(oauthGrant)
    .where(eq(oauthGrant.clientId, oauthClientApproval.clientId));
  return db
    .select({
      id: oauthClientApproval.id,
      clientId: oauthClientApproval.clientId,
      name: oauthClientApproval.name,
      redirectUris: oauthClientApproval.redirectUris,
      approvedAt: oauthClientApproval.approvedAt,
      maximumAccess: oauthClientApproval.maximumAccess,
      disabled: sql<boolean>`${oauthClientApproval.disabledAt} IS NOT NULL`,
      approvedBy: {
        id: actor.id,
        kind: actor.kind,
        handle: actor.handle,
        displayName: actor.displayName,
        ownerId: sql<null>`NULL`,
        deactivatedAt: actor.deactivatedAt,
      },
      connections: {
        grants: connections.grants,
        people: connections.people,
        writableGrants: connections.writableGrants,
        writablePeople: connections.writablePeople,
      },
      lastUsedAt: sql`(${lastUsedAt})`.mapWith(oauthGrant.lastUsedAt),
      document: {
        fetchedAt: oauthClient.fetchedAt,
        redirectUris: oauthClient.redirectUris,
      },
    })
    .from(oauthClientApproval)
    .innerJoin(actor, eq(actor.id, oauthClientApproval.approvedBy))
    .crossJoinLateral(connections)
    .leftJoin(
      oauthClient,
      and(
        eq(oauthClient.id, oauthClientApproval.clientId),
        sql`${oauthClient.fetchedAt} > ${oauthClientApproval.approvedAt}`,
      ),
    );
}

function toApproval({
  document,
  ...row
}: Awaited<ReturnType<typeof approvalsQuery>>[number]): OAuthClientApproval {
  return {
    ...row,
    connections: describeConnections(row.connections),
    host: new URL(row.clientId).host,
    approvedBy: toActorSummary(row.approvedBy),
    approvedAt: row.approvedAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    documentNow: document?.fetchedAt
      ? {
          fetchedAt: document.fetchedAt.toISOString(),
          notApproved: urisAbsentFrom(document.redirectUris, row.redirectUris),
        }
      : null,
  };
}

export async function findOAuthClientApproval(db: Queryable, id: string) {
  const [row] = await approvalsQuery(db).where(eq(oauthClientApproval.id, id));
  return row ? toApproval(row) : null;
}

export async function listOAuthClientApprovals(
  db: Queryable,
  { limit, after }: { limit: number; after: string | null },
) {
  const rows = await approvalsQuery(db)
    .where(
      after === null
        ? undefined
        : sql`
      (${oauthClientApproval.approvedAt}, ${oauthClientApproval.id}) < (
        SELECT approved_at, id FROM oauth_client_approval WHERE id = ${after}
      )`,
    )
    .orderBy(desc(oauthClientApproval.approvedAt), desc(oauthClientApproval.id))
    .limit(limit + 1);
  return rows.map(toApproval);
}

async function endDocumentGrants(
  tx: Transaction,
  grants: Awaited<ReturnType<typeof holdClientGrants>>,
) {
  if (grants.length === 0) return { grantsEnded: 0, people: 0 };
  const ids = sql.param(grants.map(({ id }) => id));
  const affected = sql`${oauthGrant.id} = ANY(${ids}::uuid[])`;
  const live = await tx
    .select({ userId: oauthGrant.userId })
    .from(oauthGrant)
    .where(and(affected, liveGrant));
  await tx.delete(oauthGrant).where(affected);
  const { grants: grantsEnded, people } = connectionsOf(live);
  return { grantsEnded, people };
}

async function savedApproval(tx: Transaction, id: string) {
  const approval = await findOAuthClientApproval(tx, id);
  if (!approval) throw new Error("OAuth client approval was not saved");
  return approval;
}

export async function approveDocument(
  tx: Transaction,
  {
    preview: sealed,
    maximumAccess,
  }: { preview: string; maximumAccess?: OAuthAccess | undefined },
  admin: ApprovalAdmin,
  { secretKey, now }: { secretKey: SecretKey; now: () => Date },
) {
  const preview = openPreview(secretKey, sealed);
  if (!preview || !madeIn(preview, admin))
    return { invalid: "Fetch the document again in this sign-in." };
  if (preview.expiresAt <= now().getTime()) {
    return {
      invalid:
        "The document was fetched more than 10 minutes ago. Fetch it again.",
    };
  }
  const { clientId, name, redirectUris } = preview;
  const grants = await holdClientGrants(tx, clientId);
  const values = {
    name,
    redirectUris,
    approvedBy: admin.userId,
    approvedAt: sql`clock_timestamp()`,
    disabledAt: null,
  };
  const [inserted] =
    preview.approvedAt === null
      ? await tx
          .insert(oauthClientApproval)
          .values({ clientId, ...values })
          .onConflictDoNothing({ target: oauthClientApproval.clientId })
          .returning({ id: oauthClientApproval.id })
      : [];
  const current = await readApproval(tx, clientId, { lock: "update" });
  const stale = {
    invalid:
      "The approval changed after the document was fetched. Fetch it again.",
  };
  if (!current) return stale;
  const metadataChanged =
    inserted !== undefined || !approvalMatches(current, preview);
  const next = maximumAccess ?? current.maximumAccess;
  const accessChanged = current.maximumAccess !== next;
  if (
    !inserted &&
    (metadataChanged || accessChanged) &&
    (current.approvedAt !== preview.approvedAt ||
      current.disabledVersion !== preview.disabledAt ||
      (accessChanged &&
        preview.maximumAccess !== undefined &&
        current.maximumAccess !== preview.maximumAccess))
  ) {
    return stale;
  }
  if (metadataChanged) {
    if (!inserted) {
      await tx
        .update(oauthClientApproval)
        .set(values)
        .where(eq(oauthClientApproval.id, current.id));
    }
    const ended = await endDocumentGrants(
      tx,
      grantsOutside(grants, redirectUris),
    );
    await audit(tx, {
      action: "oauthClientDocumentApprove",
      outcome: "success",
      actorId: admin.userId,
      userId: admin.userId,
      client: admin.client,
      detail: {
        approvalId: current.id,
        clientId,
        name,
        redirectUris,
        previousRedirectUris: inserted
          ? null
          : current.redirectUris.filter(
              (uri) => !redirectUriHasCredentials(uri),
            ),
        wasDisabled: current.disabledAt !== null,
        ...ended,
      },
    });
  }
  if (accessChanged) {
    await saveApprovalMaximum(
      tx,
      { ...current, name, disabledAt: null },
      next,
      admin,
    );
  } else if (current.disabledAt !== null && next === "read") {
    const narrowed = await narrowGrants(tx, eq(oauthGrant.clientId, clientId));
    if (narrowed.grantsNarrowed > 0) {
      await audit(tx, {
        action: "oauthClientAccessChange",
        outcome: "success",
        actorId: admin.userId,
        userId: admin.userId,
        client: admin.client,
        detail: {
          approvalId: current.id,
          clientId,
          name,
          maximumAccess: { from: "full", to: "read" },
          ...narrowed,
        },
      });
    }
  }
  return {
    created: inserted !== undefined,
    approval: await savedApproval(tx, current.id),
  };
}

async function saveApprovalMaximum(
  tx: Transaction,
  current: NonNullable<Awaited<ReturnType<typeof readApproval>>>,
  maximumAccess: OAuthAccess,
  admin: OAuthAdmin,
) {
  await tx
    .update(oauthClientApproval)
    .set({ maximumAccess })
    .where(eq(oauthClientApproval.id, current.id));
  await applyMaximumAccessChange(
    tx,
    {
      clientId: current.clientId,
      name: current.name,
      approvalId: current.id,
      disabled: current.disabledAt !== null,
    },
    current.maximumAccess,
    maximumAccess,
    admin,
  );
}

async function holdApproval(tx: Transaction, id: string) {
  const [found] = await tx
    .select({ clientId: oauthClientApproval.clientId })
    .from(oauthClientApproval)
    .where(eq(oauthClientApproval.id, id));
  if (!found) return null;
  const grants = await holdClientGrants(tx, found.clientId);
  const approval = await readApproval(tx, found.clientId, { lock: "update" });
  return approval ? { approval, grants } : null;
}

export async function changeApprovalMaximum(
  tx: Transaction,
  id: string,
  maximumAccess: OAuthAccess,
  admin: OAuthAdmin,
) {
  const held = await holdApproval(tx, id);
  if (!held) return null;
  if (held.approval.maximumAccess !== maximumAccess) {
    await saveApprovalMaximum(tx, held.approval, maximumAccess, admin);
  }
  return savedApproval(tx, id);
}

export async function disableApproval(
  tx: Transaction,
  id: string,
  admin: OAuthAdmin,
) {
  const held = await holdApproval(tx, id);
  if (!held) return null;
  const { approval: current, grants } = held;
  const { clientId } = current;
  if (current.disabledAt === null) {
    await tx
      .update(oauthClientApproval)
      .set({ disabledAt: sql`clock_timestamp()` })
      .where(eq(oauthClientApproval.id, id));
    const ended = await endDocumentGrants(tx, grants);
    await audit(tx, {
      action: "oauthClientDocumentDisable",
      outcome: "success",
      actorId: admin.userId,
      userId: admin.userId,
      client: admin.client,
      detail: { approvalId: id, clientId, name: current.name, ...ended },
    });
  }
  return savedApproval(tx, id);
}
