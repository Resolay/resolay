import {
  type Email,
  type Handle,
  User,
  type WorkspaceRole,
} from "@resolay/schema";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { isUniqueViolation, one, type Queryable } from "./client.ts";
import { actor, appUser, uniqueConstraint } from "./schema.ts";

export const userColumns = {
  id: actor.id,
  handle: actor.handle,
  displayName: actor.displayName,
  createdAt: actor.createdAt,
  deactivatedAt: actor.deactivatedAt,
  email: appUser.email,
  role: appUser.role,
  breakGlass: appUser.breakGlass,
  owner: appUser.owner,
};

export type UserRow = {
  id: string;
  handle: string;
  displayName: string;
  createdAt: Date;
  deactivatedAt: Date | null;
  email: string;
  role: WorkspaceRole;
  breakGlass: boolean;
  owner: boolean;
};

export function toUser(row: UserRow): User {
  return User.parse({
    ...row,
    workspaceRole: row.owner ? "owner" : row.role,
    kind: "human",
    createdAt: row.createdAt.toISOString(),
    deactivatedAt: row.deactivatedAt?.toISOString() ?? null,
  });
}

export function holdsAdminRole(actorId: string): SQL<boolean> {
  return sql<boolean>`exists (select 1 from ${appUser} where ${and(eq(appUser.actorId, actorId), eq(appUser.role, "admin"))})`;
}

export function holdsOwnerFlag(actorId: string | SQL): SQL<boolean> {
  return sql<boolean>`exists (select 1 from ${appUser} where ${and(eq(appUser.actorId, actorId), appUser.owner)})`;
}

export function usersQuery(db: Queryable) {
  return db
    .select(userColumns)
    .from(appUser)
    .innerJoin(actor, eq(actor.id, appUser.actorId));
}

export async function findUserRow(
  db: Queryable,
  id: string,
): Promise<UserRow | null> {
  const [row] = await usersQuery(db).where(eq(appUser.actorId, id));
  return row ?? null;
}

export async function findUser(
  db: Queryable,
  id: string,
): Promise<User | null> {
  const row = await findUserRow(db, id);
  return row ? toUser(row) : null;
}

export type NewUser = {
  email: Email;
  emailTrusted: boolean;
  handle: Handle;
  displayName: string;
  role: WorkspaceRole;
  owner: boolean;
  passwordHash: string | null;
  breakGlass: boolean;
};

export type CreateUserResult =
  | { created: true; user: User }
  | { created: false; conflict: "handle-taken" | "email-taken" };

export async function createUser(
  db: Queryable,
  newUser: NewUser,
): Promise<CreateUserResult> {
  try {
    return await db.transaction(async (tx) => {
      const { id } = one(
        await tx
          .insert(actor)
          .values({
            kind: "human",
            handle: newUser.handle,
            displayName: newUser.displayName,
          })
          .returning({ id: actor.id }),
      );
      await tx.insert(appUser).values({
        actorId: id,
        email: newUser.email,
        emailTrusted: newUser.emailTrusted,
        role: newUser.role,
        owner: newUser.owner,
        passwordHash: newUser.passwordHash,
        breakGlass: newUser.breakGlass,
      });
      const user = toUser(one(await usersQuery(tx).where(eq(actor.id, id))));
      return { created: true as const, user };
    });
  } catch (error) {
    if (isUniqueViolation(error, uniqueConstraint.actorHandle)) {
      return { created: false, conflict: "handle-taken" };
    }
    if (isUniqueViolation(error, uniqueConstraint.userEmail)) {
      return { created: false, conflict: "email-taken" };
    }
    throw error;
  }
}
