import {
  type Email,
  type Handle,
  type ManagedUser,
  User,
  type WorkspaceRole,
} from "@resolay/schema";
import { eq, sql } from "drizzle-orm";
import { isUniqueViolation, one, type Queryable } from "./client.ts";
import {
  actor,
  appUser,
  identityProvider,
  uniqueConstraint,
  userIdentity,
} from "./schema.ts";

export const userColumns = {
  id: actor.id,
  handle: actor.handle,
  displayName: actor.displayName,
  createdAt: actor.createdAt,
  deactivatedAt: actor.deactivatedAt,
  email: appUser.email,
  role: appUser.role,
  breakGlass: appUser.breakGlass,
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
};

export function toUser(row: UserRow): User {
  return User.parse({
    ...row,
    kind: "human",
    createdAt: row.createdAt.toISOString(),
    deactivatedAt: row.deactivatedAt?.toISOString() ?? null,
  });
}

export function usersQuery(db: Queryable) {
  return db
    .select(userColumns)
    .from(appUser)
    .innerJoin(actor, eq(actor.id, appUser.actorId));
}

const singleSignOn = sql<boolean>`exists(select 1 from ${userIdentity} inner join ${identityProvider} on ${identityProvider.id} = ${userIdentity.providerId} where ${userIdentity.userId} = ${actor.id} and ${identityProvider.enabled})`;

export function managedUsersQuery(db: Queryable) {
  return db
    .select({ ...userColumns, singleSignOn })
    .from(appUser)
    .innerJoin(actor, eq(actor.id, appUser.actorId));
}

export function toManagedUser(
  row: UserRow & { singleSignOn: boolean },
): ManagedUser {
  return { ...toUser(row), singleSignOn: row.singleSignOn };
}

export async function findUser(
  db: Queryable,
  id: string,
): Promise<User | null> {
  const [row] = await usersQuery(db).where(eq(appUser.actorId, id));
  return row ? toUser(row) : null;
}

export type NewUser = {
  email: Email;
  handle: Handle;
  displayName: string;
  role: WorkspaceRole;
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
        role: newUser.role,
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
