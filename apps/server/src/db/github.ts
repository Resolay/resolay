import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { Database, Queryable, Transaction } from "./client.ts";
import { bindPullRequests, cleared } from "./pull-requests.ts";
import { githubApp, githubRepository, pullRequest } from "./schema.ts";

export type StoredGitHubApp = typeof githubApp.$inferSelect;

export type RepositoryList = {
  installation: { id: number; account: string } | null;
  repositories: (typeof githubRepository.$inferInsert)[];
};

export async function findGitHubApp(db: Queryable) {
  const [app] = await db.select().from(githubApp);
  return app ?? null;
}

export async function beginRepositoryList(db: Queryable) {
  const [begun] = await db
    .select({
      app: githubApp,
      startedAt: sql`clock_timestamp()`.mapWith(githubApp.listedAt),
    })
    .from(githubApp);
  return begun ?? null;
}

export function listedRepositories(db: Queryable) {
  const { githubId: id, owner, name, private: hidden } = githubRepository;
  return db
    .select({ id, owner, name, private: hidden })
    .from(githubRepository)
    .orderBy(asc(owner), asc(name));
}

export async function insertGitHubApp(
  db: Queryable,
  app: typeof githubApp.$inferInsert,
) {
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
) {
  const replaced = await db
    .update(githubApp)
    .set({ privateKey })
    .where(eq(githubApp.appId, appId))
    .returning({ id: githubApp.id });
  return replaced.length > 0;
}

export async function changeWebhookSecrets(
  tx: Transaction,
  appId: number,
  change: (sealed: Buffer) => Buffer,
): Promise<boolean> {
  const ofApp = eq(githubApp.appId, appId);
  const [app] = await tx.select().from(githubApp).where(ofApp).for("update");
  if (!app) return false;
  const webhookSecrets = change(app.webhookSecrets);
  await tx.update(githubApp).set({ webhookSecrets }).where(ofApp);
  return true;
}

export async function noteDelivery(db: Queryable, appId: number) {
  const { webhookSeenAt } = githubApp;
  await db
    .update(githubApp)
    .set({ webhookSeenAt: sql`now()` })
    .where(
      sql`${githubApp.appId} = ${appId} AND coalesce(${webhookSeenAt} < now() - interval '1 minute', true)`,
    );
}

export async function saveRepositoryList(
  db: Database,
  appId: number,
  startedAt: Date,
  { installation, repositories }: RepositoryList,
): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await tx
      .update(githubApp)
      .set({
        installationId: installation?.id ?? null,
        listedAt: startedAt,
        ...(installation && { account: installation.account }),
      })
      .where(
        and(
          eq(githubApp.appId, appId),
          or(isNull(githubApp.listedAt), lt(githubApp.listedAt, startedAt)),
        ),
      )
      .returning({ id: githubApp.id });
    if (current.length === 0) return;
    await tx.delete(githubRepository);
    if (repositories.length > 0) {
      await tx.insert(githubRepository).values(repositories);
    }
    await bindPullRequests(tx);
    await tx
      .update(pullRequest)
      .set(cleared)
      .where(
        sql`${pullRequest.state} IS NOT NULL AND ${pullRequest.githubRepositoryId} NOT IN (SELECT ${githubRepository.githubId} FROM ${githubRepository})`,
      );
  });
}

export async function deleteGitHubApp(db: Queryable) {
  const [removed] = await db.delete(githubApp).returning();
  return removed ?? null;
}
