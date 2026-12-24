import { and, asc, eq, isNull, lte, or } from "drizzle-orm";
import type { Database, Queryable } from "./client.ts";
import { githubApp, githubRepository } from "./schema.ts";

export type StoredGitHubApp = typeof githubApp.$inferSelect;
export type StoredGitHubRepository = typeof githubRepository.$inferSelect;

export type RepositoryList = {
  installationId: number | null;
  repositories: StoredGitHubRepository[];
};

export async function findGitHubApp(
  db: Queryable,
): Promise<StoredGitHubApp | null> {
  const [app] = await db.select().from(githubApp);
  return app ?? null;
}

export function listedRepositories(
  db: Queryable,
): Promise<StoredGitHubRepository[]> {
  return db
    .select()
    .from(githubRepository)
    .orderBy(asc(githubRepository.owner), asc(githubRepository.name));
}

export async function insertGitHubApp(
  db: Queryable,
  app: typeof githubApp.$inferInsert,
): Promise<StoredGitHubApp | null> {
  const [stored] = await db
    .insert(githubApp)
    .values(app)
    .onConflictDoNothing()
    .returning();
  return stored ?? null;
}

export async function replacePrivateKey(
  db: Queryable,
  appId: number,
  privateKey: Buffer,
): Promise<boolean> {
  const replaced = await db
    .update(githubApp)
    .set({ privateKey })
    .where(eq(githubApp.appId, appId))
    .returning({ id: githubApp.id });
  return replaced.length > 0;
}

export async function saveRepositoryList(
  db: Database,
  appId: number,
  startedAt: Date,
  { installationId, repositories }: RepositoryList,
): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await tx
      .update(githubApp)
      .set({ installationId, listedAt: startedAt })
      .where(
        and(
          eq(githubApp.appId, appId),
          or(isNull(githubApp.listedAt), lte(githubApp.listedAt, startedAt)),
        ),
      )
      .returning({ id: githubApp.id });
    if (current.length === 0) return;
    await tx.delete(githubRepository);
    if (repositories.length > 0) {
      await tx.insert(githubRepository).values(repositories);
    }
  });
}

export async function deleteGitHubApp(
  db: Queryable,
): Promise<StoredGitHubApp | null> {
  const [removed] = await db.delete(githubApp).returning();
  await db.delete(githubRepository);
  return removed ?? null;
}
