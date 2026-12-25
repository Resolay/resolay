import {
  type Email,
  type Handle,
  systemHandle,
  type User,
} from "@resolay/schema";
import { sql } from "drizzle-orm";
import { type Database, one, type Transaction } from "../db/client.ts";
import { createProject, defaultProjectKey } from "../db/projects.ts";
import { actor, setupToken, workspace } from "../db/schema.ts";
import { createUser } from "../db/users.ts";
import { readWorkspace } from "../db/workspace.ts";
import { actorCreated } from "../events/actor-events.ts";
import { type EventActor, transactWithEvents } from "../events/log.ts";
import { audit } from "./audit.ts";
import { hashPassword, randomUrlToken, sameHash, sha256 } from "./secrets.ts";
import {
  type ClientInfo,
  type StartedSession,
  startSession,
} from "./sessions.ts";
import { type Attempt, enforceFailureLimits } from "./throttle.ts";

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
  | { outcome: "complete"; user: User; session: StartedSession | null }
  | { outcome: "already-complete" }
  | { outcome: "invalid-token" }
  | { outcome: "blocked"; blockedFor: number };

export async function bootstrapWorkspace(
  db: Database,
  request: BootstrapRequest,
  proof:
    | { kind: "setup-token"; token: string; client: ClientInfo }
    | { kind: "shell" },
): Promise<BootstrapResult> {
  const { result } = await transactWithEvents<BootstrapResult>(
    db,
    async (tx) => {
      const [stored] = await tx.select().from(setupToken).for("update");
      if (await readWorkspace(tx)) {
        return { result: { outcome: "already-complete" }, events: [] };
      }
      const { rows } = await tx.execute<{ at: string }>(
        sql`SELECT statement_timestamp()::text AS at`,
      );
      const asOf = sql`${one(rows).at}::timestamptz`;
      if (proof.kind === "setup-token") {
        const attempt: Attempt = { action: "setup", detail: {} };
        const blockedFor = await enforceFailureLimits(
          tx,
          attempt,
          proof.client,
          asOf,
        );
        if (blockedFor !== null) {
          return { result: { outcome: "blocked", blockedFor }, events: [] };
        }
        if (!(stored && sameHash(stored.tokenHash, sha256(proof.token)))) {
          await audit(tx, {
            ...attempt,
            at: asOf,
            outcome: "failure",
            client: proof.client,
          });
          return { result: { outcome: "invalid-token" }, events: [] };
        }
      }
      const passwordHash = await hashPassword(request.admin.password);
      const system = await createWorkspaceRows(tx, request.workspaceName);
      const created = await createUser(tx, {
        email: request.admin.email,
        emailTrusted: true,
        handle: request.admin.handle,
        displayName: request.admin.displayName,
        role: "admin",
        owner: true,
        passwordHash,
        breakGlass: true,
      });
      if (!created.created) {
        throw new Error(
          `The first user cannot conflict, got ${created.conflict}`,
        );
      }
      const project = await createProject(
        tx,
        system,
        {
          key: defaultProjectKey(request.workspaceName),
          name: request.workspaceName,
          agentGuidance: null,
          visibility: "private",
        },
        created.user.id,
      );
      if ("problem" in project) {
        throw new Error("The first project's key cannot be taken yet");
      }
      await tx.delete(setupToken);
      await audit(tx, {
        action: "setup",
        at: asOf,
        outcome: "success",
        ...(proof.kind === "shell"
          ? { actorId: null }
          : { actorId: created.user.id, client: proof.client }),
        userId: created.user.id,
        detail: { via: proof.kind },
      });
      const session =
        proof.kind === "setup-token"
          ? await startSession(
              tx,
              created.user.id,
              proof.client,
              "password",
              null,
            )
          : null;
      return {
        result: { outcome: "complete", user: created.user, session },
        events: [actorCreated(system, created.user), ...project.events],
      };
    },
  );
  return result;
}

async function createWorkspaceRows(
  tx: Transaction,
  name: string,
): Promise<EventActor> {
  await tx.insert(workspace).values({ name });
  const { id } = one(
    await tx
      .insert(actor)
      .values({ kind: "system", handle: systemHandle, displayName: "System" })
      .returning({ id: actor.id }),
  );
  return { id, kind: "system" };
}
