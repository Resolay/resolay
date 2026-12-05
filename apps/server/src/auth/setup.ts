import {
  type Email,
  type Handle,
  systemHandle,
  type User,
} from "@resolay/schema";
import type { Database, Transaction } from "../db/client.ts";
import { actor, setupToken, workspace } from "../db/schema.ts";
import { createUser } from "../db/users.ts";
import { readWorkspace } from "../db/workspace.ts";
import { audit } from "./audit.ts";
import { hashPassword, randomUrlToken, sameHash, sha256 } from "./secrets.ts";

export async function prepareSetup(
  db: Database,
  fixedToken: string | null,
): Promise<string | null> {
  if (await readWorkspace(db)) return null;
  const token = fixedToken ?? randomUrlToken();
  await db
    .insert(setupToken)
    .values({ tokenHash: sha256(token) })
    .onConflictDoUpdate({
      target: setupToken.id,
      set: { tokenHash: sha256(token) },
    });
  return token;
}

export type BootstrapRequest = {
  workspaceName: string;
  admin: {
    email: Email;
    handle: Handle;
    displayName: string;
    password: string;
  };
};

export type BootstrapResult =
  | { outcome: "complete"; user: User }
  | { outcome: "already-complete" }
  | { outcome: "invalid-token" };

export async function bootstrapWorkspace(
  db: Database,
  request: BootstrapRequest,
  proof: { kind: "setup-token"; token: string } | { kind: "shell" },
): Promise<BootstrapResult> {
  const passwordHash = await hashPassword(request.admin.password);
  return db.transaction(async (tx) => {
    const [stored] = await tx.select().from(setupToken).for("update");
    if (await readWorkspace(tx)) return { outcome: "already-complete" };
    if (
      proof.kind === "setup-token" &&
      !(stored && sameHash(stored.tokenHash, sha256(proof.token)))
    ) {
      return { outcome: "invalid-token" };
    }
    await createWorkspaceRows(tx, request.workspaceName);
    const created = await createUser(tx, {
      email: request.admin.email,
      handle: request.admin.handle,
      displayName: request.admin.displayName,
      role: "admin",
      passwordHash,
      breakGlass: true,
    });
    if (!created.created) {
      throw new Error(
        `The first user cannot conflict, got ${created.conflict}`,
      );
    }
    await tx.delete(setupToken);
    await audit(tx, {
      action: "setup",
      outcome: "success",
      userId: created.user.id,
      detail: { via: proof.kind },
    });
    return { outcome: "complete", user: created.user };
  });
}

async function createWorkspaceRows(
  tx: Transaction,
  name: string,
): Promise<void> {
  await tx.insert(workspace).values({ name });
  await tx
    .insert(actor)
    .values({ kind: "system", handle: systemHandle, displayName: "System" });
}
