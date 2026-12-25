import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  type AuditEntryType,
  connectGitHubRoute,
  createGitHubManifestRoute,
  disconnectGitHubRoute,
  type GitHubConnection,
  getGitHubConnectionRoute,
  replaceGitHubPrivateKeyRoute,
  replaceGitHubWebhookSecretRoute,
} from "@resolay/schema";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { z } from "zod";
import { audit } from "../../auth/audit.ts";
import { holdSessionAndAccount, sessionHashOf } from "../../auth/sessions.ts";
import { readSnapshot, type Transaction } from "../../db/client.ts";
import {
  beginRepositoryList,
  changeWebhookSecrets,
  deleteGitHubApp,
  findGitHubApp,
  insertGitHubApp,
  listedRepositories,
  replacePrivateKey,
  type StoredGitHubApp,
  saveRepositoryList,
} from "../../db/github.ts";
import { appUser } from "../../db/schema.ts";
import { failureOf } from "../../github/client.ts";
import { readRepositoryList } from "../../github/repositories.ts";
import { rsaKeyOf } from "../../github/token.ts";
import {
  withPendingSecret,
  withSecretInUse,
} from "../../github/webhook-secrets.ts";
import { openedOrNull, type SecretKey, seal } from "../../secret-box.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorizeOwner,
  authorizeSession,
  clientInfo,
  holdOwner,
} from "../caller.ts";
import { problem } from "../problem.ts";
import { githubWebhookPath } from "./github-webhook.ts";

const stateLifetimeMs = 60 * 60_000;
const listFreshMs = 30_000;
const listBudgetMs = 30_000;
const appNameMaxLength = 34;

const State = z.object({ session: z.string(), expiresAt: z.number() });

const Conversion = z.object({
  id: z.number().int(),
  slug: z.string(),
  client_id: z.string(),
  pem: z.string(),
  webhook_secret: z.string().nullish(),
  owner: z.object({ id: z.number().int(), login: z.string() }),
});

function authorizeOwnerSession(c: Context<AppEnv>) {
  const auth = authorizeSession(c, "admin");
  if ("denied" in auth || auth.caller.owner) return auth;
  return { denied: problem(c, "workspace-owner-required") } as const;
}

type OwnerSession = Exclude<
  ReturnType<typeof authorizeOwnerSession>,
  { denied: unknown }
>;

async function stillOwner(
  tx: Transaction,
  { user, sessionId }: OwnerSession,
): Promise<boolean> {
  const [held] = await tx
    .select({ owner: appUser.owner })
    .from(appUser)
    .where(eq(appUser.actorId, user.id))
    .for("share");
  if (!held?.owner) return false;
  return holdSessionAndAccount(tx, user.id, sessionId, "share");
}

function failed(operation: string, failure: string) {
  process.stderr.write(`github ${operation}: ${failure}\n`);
  return failure === "refused" ? "github-refused" : "github-unavailable";
}

function stateOf(key: SecretKey, sealed: string): z.infer<typeof State> | null {
  const opened = openedOrNull(key, Buffer.from(sealed, "base64url"));
  try {
    return State.safeParse(JSON.parse(opened ?? "null")).data ?? null;
  } catch {
    return null;
  }
}

function toConnection(
  { appId, slug, account, installationId, ...app }: StoredGitHubApp,
  repositories: GitHubConnection["repositories"],
): GitHubConnection {
  const installed = installationId !== null;
  const listedAt = app.listedAt?.toISOString() ?? null;
  const lastDeliveryAt = app.webhookSeenAt?.toISOString() ?? null;
  const times = { listedAt, lastDeliveryAt };
  return { appId, slug, account, installed, ...times, repositories };
}

export function repositoryLister({
  db,
  secretKey,
  github,
  now,
}: Pick<AppDependencies, "db" | "secretKey" | "github" | "now">) {
  let listing: Promise<boolean> | null = null;
  async function list(): Promise<boolean> {
    const begun = await beginRepositoryList(db);
    const age = begun?.app.listedAt
      ? begun.startedAt.getTime() - begun.app.listedAt.getTime()
      : listFreshMs;
    const privateKey =
      begun && rsaKeyOf(openedOrNull(secretKey, begun.app.privateKey));
    if (!begun || !privateKey || age < listFreshMs) return true;
    const { appId, clientId, accountId } = begun.app;
    const end = now().getTime() + listBudgetMs;
    const read = await readRepositoryList(
      github.as({ clientId, privateKey }),
      accountId,
      () => now().getTime() >= end,
    );
    if ("failure" in read) failed("list", read.failure);
    else await saveRepositoryList(db, appId, begun.startedAt, read);
    return !("failure" in read);
  }

  return () => {
    listing ??= list().finally(() => {
      listing = null;
    });
    return listing;
  };
}

export function registerGitHubRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, publicUrl, secretKey, github, listRepositories, now }: AppDependencies,
): void {
  const record = (
    tx: Transaction,
    c: Context<AppEnv>,
    { user }: OwnerSession,
    action: AuditEntryType,
    detail: Record<string, unknown>,
  ) =>
    audit(tx, {
      action,
      outcome: "success",
      actorId: user.id,
      client: clientInfo(c),
      detail,
    });

  app.openapi(createGitHubManifestRoute, (c) => {
    const auth = authorizeOwnerSession(c);
    if ("denied" in auth) return auth.denied;
    const { organization } = c.req.valid("json");
    const state = seal(
      secretKey,
      JSON.stringify({
        session: sessionHashOf(auth.sessionId),
        expiresAt: now().getTime() + stateLifetimeMs,
      }),
    ).toString("base64url");
    const manifest = JSON.stringify({
      name: `Resolay ${publicUrl.hostname}`.slice(0, appNameMaxLength),
      url: publicUrl.origin,
      redirect_url: new URL("/settings/admin/github", publicUrl).href,
      hook_attributes: {
        url: new URL(githubWebhookPath, publicUrl).href,
        active: false,
      },
      public: false,
      default_permissions: {
        metadata: "read",
        pull_requests: "read",
        checks: "read",
        statuses: "read",
      },
      default_events: [
        "pull_request",
        "pull_request_review",
        "check_suite",
        "status",
        "repository",
      ],
    });
    const owner = organization ? `/organizations/${organization}` : "";
    const url = `https://github.com${owner}/settings/apps/new?state=${state}`;
    return c.json({ url, manifest, state }, 200);
  });

  app.openapi(connectGitHubRoute, async (c) => {
    const auth = authorizeOwnerSession(c);
    if ("denied" in auth) return auth.denied;
    const { code, state } = c.req.valid("json");
    const started = stateOf(secretKey, state);
    if (
      started?.session !== sessionHashOf(auth.sessionId) ||
      started.expiresAt <= now().getTime()
    ) {
      return problem(c, "github-state-invalid");
    }
    if (await findGitHubApp(db)) return problem(c, "github-already-connected");
    const answer = await github.convert(code);
    const failure = failureOf(answer);
    const converted = Conversion.safeParse(Object(answer).body);
    if (failure || !converted.success) {
      return problem(c, failed("connect", failure ?? "refused"));
    }
    const { id: appId, slug, owner, ...created } = converted.data;
    const secrets = created.webhook_secret ? [created.webhook_secret] : [];
    const stored = await db.transaction(async (tx) => {
      if (!(await stillOwner(tx, auth))) return "demoted" as const;
      const inserted = await insertGitHubApp(tx, {
        appId,
        clientId: created.client_id,
        slug,
        accountId: owner.id,
        account: owner.login,
        privateKey: seal(secretKey, created.pem),
        webhookSecrets: seal(secretKey, JSON.stringify(secrets)),
      });
      const detail = { appId, slug, account: owner.login };
      if (inserted) await record(tx, c, auth, "githubConnect", detail);
      return inserted;
    });
    if (stored === "demoted") return problem(c, "workspace-owner-required");
    if (!stored) return problem(c, "github-already-connected");
    return c.json(toConnection(stored, []), 201);
  });

  app.openapi(getGitHubConnectionRoute, async (c) => {
    const auth = authorizeOwner(c);
    if ("denied" in auth) return auth.denied;
    await listRepositories();
    const connection = await db.transaction(async (tx) => {
      const current = await findGitHubApp(tx);
      return current && toConnection(current, await listedRepositories(tx));
    }, readSnapshot);
    return connection ? c.json(connection, 200) : problem(c, "not-found");
  });

  app.openapi(replaceGitHubPrivateKeyRoute, async (c) => {
    const auth = authorizeOwnerSession(c);
    if ("denied" in auth) return auth.denied;
    const stored = await findGitHubApp(db);
    if (!stored) return problem(c, "not-found");
    const { appId, clientId } = stored;
    const privateKey = rsaKeyOf(c.req.valid("json").privateKey);
    if (!privateKey) return problem(c, "github-refused");
    const answer = await github.as({ clientId, privateKey })(
      { kind: "app" },
      { path: "/app" },
    );
    const ofApp = Object(Object(answer).body).id === appId;
    const failure = failureOf(answer) ?? (ofApp ? null : "refused");
    if (failure) return problem(c, failed("key", failure));
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const replaced = await db.transaction(async (tx) => {
      if (!(await stillOwner(tx, auth))) return "demoted" as const;
      const written = await replacePrivateKey(tx, appId, seal(secretKey, pem));
      const detail = { appId, secret: "privateKey" };
      if (written) await record(tx, c, auth, "githubSecretChange", detail);
      return written;
    });
    if (replaced === "demoted") return problem(c, "workspace-owner-required");
    return replaced ? c.body(null, 204) : problem(c, "not-found");
  });

  app.openapi(replaceGitHubWebhookSecretRoute, async (c) => {
    const auth = authorizeOwnerSession(c);
    if ("denied" in auth) return auth.denied;
    const stored = await findGitHubApp(db);
    if (!stored) return problem(c, "not-found");
    const { appId, clientId } = stored;
    const privateKey = rsaKeyOf(openedOrNull(secretKey, stored.privateKey));
    if (!privateKey) return problem(c, "github-refused");
    let secret = "";
    const added = await db.transaction(async (tx) => {
      if (!(await stillOwner(tx, auth))) return "demoted" as const;
      return changeWebhookSecrets(tx, appId, (sealed) => {
        const pending = withPendingSecret(secretKey, sealed, now().getTime());
        secret = pending.secret;
        return pending.sealed;
      });
    });
    if (added === "demoted") return problem(c, "workspace-owner-required");
    if (!added) return problem(c, "not-found");
    const url = new URL(githubWebhookPath, publicUrl).href;
    const app = { clientId, privateKey };
    const answer = await github.setWebhook(app, { url, secret });
    const failure = failureOf(answer);
    if (failure) {
      const slug = failed("webhook secret", failure);
      const aboutKey = answer.kind !== "answered" || answer.status === 401;
      const detail =
        "GitHub refused to change the webhook for a reason other than the app's key";
      return slug === "github-refused" && !aboutKey
        ? problem(c, slug, { detail })
        : problem(c, slug);
    }
    const replaced = await db.transaction(async (tx) => {
      const written = await changeWebhookSecrets(tx, appId, (sealed) =>
        withSecretInUse(secretKey, sealed, secret, now().getTime()),
      );
      const detail = { appId, secret: "webhookSecret" };
      if (written) await record(tx, c, auth, "githubSecretChange", detail);
      return written;
    });
    return replaced ? c.body(null, 204) : problem(c, "not-found");
  });

  app.openapi(disconnectGitHubRoute, async (c) => {
    const auth = authorizeOwnerSession(c);
    if ("denied" in auth) return auth.denied;
    await db.transaction(async (tx) => {
      await holdOwner(tx, auth.caller);
      const removed = await deleteGitHubApp(tx);
      if (!removed) return;
      const { appId, slug, account } = removed;
      await record(tx, c, auth, "githubDisconnect", { appId, slug, account });
    });
    return c.body(null, 204);
  });
}
