import type { OAuthClientPolicy } from "@resolay/schema";
import type { Queryable, Transaction } from "../../db/client.ts";
import {
  defaultWorkspaceSettings,
  readWorkspace,
  updateWorkspaceSettings,
  type WorkspaceLock,
  type WorkspaceSettings,
} from "../../db/workspace.ts";
import { audit } from "../audit.ts";
import type { ClientInfo } from "../sessions.ts";

type StoredPolicy = WorkspaceSettings["oauthClientPolicy"];

export type OAuthAdmin = { userId: string; client: ClientInfo };

export function clientAllowed(
  client: { disabled: boolean },
  _policy: StoredPolicy,
): boolean {
  return !client.disabled;
}

export async function readOAuthClientPolicy(
  db: Queryable,
  lock?: WorkspaceLock,
): Promise<StoredPolicy> {
  return (
    (await readWorkspace(db, lock))?.settings.oauthClientPolicy ??
    defaultWorkspaceSettings.oauthClientPolicy
  );
}

export function nextOAuthClientPolicy(
  _current: StoredPolicy,
  change: OAuthClientPolicy,
): StoredPolicy {
  return change.dynamicRegistration ? "anyWithRegistration" : "any";
}

export function describeOAuthClientPolicy(
  policy: StoredPolicy,
): OAuthClientPolicy {
  return { dynamicRegistration: policy === "anyWithRegistration" };
}

export async function applyOAuthClientPolicy(
  tx: Transaction,
  change: OAuthClientPolicy,
  by: OAuthAdmin,
): Promise<OAuthClientPolicy> {
  const current = await readOAuthClientPolicy(tx, { lock: "update" });
  const next = nextOAuthClientPolicy(current, change);
  if (current !== next) {
    await updateWorkspaceSettings(tx, { oauthClientPolicy: next });
    await audit(tx, {
      action: "oauthClientPolicyChange",
      outcome: "success",
      actorId: by.userId,
      userId: by.userId,
      client: by.client,
      detail: {
        dynamicRegistration: {
          from: describeOAuthClientPolicy(current).dynamicRegistration,
          to: describeOAuthClientPolicy(next).dynamicRegistration,
        },
      },
    });
  }
  return describeOAuthClientPolicy(next);
}
