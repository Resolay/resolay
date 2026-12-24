import { createPrivateKey, type KeyObject } from "node:crypto";
import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  type AuditEntryType,
  connectGitHubRoute,
  createGitHubManifestRoute,
  disconnectGitHubRoute,
  type GitHubConnection,
  getGitHubConnectionRoute,
  replaceGitHubPrivateKeyRoute,
} from "@resolay/schema";
import type { Context } from "hono";
import { z } from "zod";
import { audit } from "../../auth/audit.ts";
import { sessionHashOf } from "../../auth/sessions.ts";
import { type Queryable, readSnapshot } from "../../db/client.ts";
import {
  deleteGitHubApp,
  findGitHubApp,
  insertGitHubApp,
  listedRepositories,
  replacePrivateKey,
  type StoredGitHubApp,
  type StoredGitHubRepository,
  saveRepositoryList,
} from "../../db/github.ts";
import { githubClient, manifestConversion } from "../../github/client.ts";
import { readRepositoryList } from "../../github/repositories.ts";
import { openedOrNull, type SecretKey, seal } from "../../secret-box.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorizeOwner,
  authorizeSession,
  clientInfo,
} from "../caller.ts";
import { problem } from "../problem.ts";

const stateLifetimeMs = 60 * 60_000;
const appNameMaxLength = 34;

const State = z.object({ session: z.string(), expiresAt: z.number() });

const Conversion = z.object({
  id: z.number().int(),
  slug: z.string(),
  client_id: z.string(),
  pem: z.string(),
  webhook_secret: z.string().nullish(),
  owner: z.object({ login: z.string() }),
});

function authorizeOwnerSession(c: Context<AppEnv>) {
  const auth = authorizeSession(c, "admin");
  if ("denied" in auth || auth.caller.owner) return auth;
  return { denied: problem(c, "workspace-owner-required") } as const;
}

function stateOf(key: SecretKey, sealed: string): z.infer<typeof State> | null {
  const opened = openedOrNull(key, Buffer.from(sealed, "base64url"));
  try {
    return State.safeParse(JSON.parse(opened ?? "null")).data ?? null;
  } catch {
    return null;
  }
}

function rsaKeyOf(pem: string): KeyObject | null {
  try {
    const key = createPrivateKey(pem);
    return key.asymmetricKeyType === "rsa" ? key : null;
  } catch {
    return null;
  }
}

function toConnection(
  app: StoredGitHubApp,
  repositories: StoredGitHubRepository[],
): GitHubConnection {
  return {
    appId: app.appId,
    slug: app.slug,
    account: app.account,
    installed: app.installationId !== null,
    listedAt: app.listedAt?.toISOString() ?? null,
    repositories: repositories.map(({ githubId, ...repository }) => ({
      id: githubId,
      ...repository,
    })),
  };
}

export function registerGitHubRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, publicUrl, secretKey, egressAllow, githubApiUrl, now }: AppDependencies,
): void {
  const reach = { apiUrl: githubApiUrl, now: () => now().getTime() };
  const record = (
    tx: Queryable,
    c: Context<AppEnv>,
    actorId: string,
    action: AuditEntryType,
    detail: Record<string, unknown>,
  ) =>
    audit(tx, {
      action,
      outcome: "success",
      actorId,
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
        expiresAt: reach.now() + stateLifetimeMs,
      }),
    ).toString("base64url");
    const manifest = JSON.stringify({
      name: `Resolay ${publicUrl.hostname}`.slice(0, appNameMaxLength),
      url: publicUrl.origin,
      redirect_url: new URL("/settings/admin/github", publicUrl).href,
      hook_attributes: {
        url: new URL("/api/v1/integrations/github/webhook", publicUrl).href,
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
      started.expiresAt <= reach.now()
    ) {
      return problem(c, "github-state-invalid");
    }
    if (await findGitHubApp(db)) return problem(c, "github-already-connected");
    const answer = await manifestConversion(code, egressAllow, reach);
    if (answer.kind !== "answered" || answer.status >= 500) {
      return problem(c, "github-unavailable");
    }
    const converted = Conversion.safeParse(answer.body);
    if (answer.status !== 201 || !converted.success) {
      return problem(c, "github-refused");
    }
    const { id: appId, slug, owner, ...created } = converted.data;
    const account = owner.login;
    const secrets = created.webhook_secret ? [created.webhook_secret] : [];
    const stored = await db.transaction(async (tx) => {
      const inserted = await insertGitHubApp(tx, {
        appId,
        clientId: created.client_id,
        slug,
        account,
        privateKey: seal(secretKey, created.pem),
        webhookSecrets: seal(secretKey, JSON.stringify(secrets)),
      });
      const detail = { appId, slug, account };
      if (inserted) await record(tx, c, auth.user.id, "githubConnect", detail);
      return inserted;
    });
    if (!stored) return problem(c, "github-already-connected");
    return c.json(toConnection(stored, []), 201);
  });

  app.openapi(getGitHubConnectionRoute, async (c) => {
    const auth = authorizeOwner(c);
    if ("denied" in auth) return auth.denied;
    const stored = await findGitHubApp(db);
    const pem = stored && openedOrNull(secretKey, stored.privateKey);
    const privateKey = pem ? rsaKeyOf(pem) : null;
    if (stored && privateKey) {
      const startedAt = now();
      const { appId, clientId, account } = stored;
      const github = githubClient({ clientId, privateKey }, egressAllow, reach);
      const list = await readRepositoryList(github, account);
      if (list) await saveRepositoryList(db, appId, startedAt, list);
    }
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
    const github = githubClient({ clientId, privateKey }, egressAllow, reach);
    const answer = await github({ kind: "app" }, { path: "/app" });
    if (answer.kind !== "answered" || answer.status >= 500) {
      return problem(c, "github-unavailable");
    }
    if (answer.status !== 200 || Object(answer.body).id !== appId) {
      return problem(c, "github-refused");
    }
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const replaced = await db.transaction(async (tx) => {
      const written = await replacePrivateKey(tx, appId, seal(secretKey, pem));
      const detail = { appId, secret: "privateKey" };
      if (written) {
        await record(tx, c, auth.user.id, "githubSecretChange", detail);
      }
      return written;
    });
    return replaced ? c.body(null, 204) : problem(c, "not-found");
  });

  app.openapi(disconnectGitHubRoute, async (c) => {
    const auth = authorizeOwnerSession(c);
    if ("denied" in auth) return auth.denied;
    await db.transaction(async (tx) => {
      const removed = await deleteGitHubApp(tx);
      if (!removed) return;
      const { appId, slug, account } = removed;
      const detail = { appId, slug, account };
      await record(tx, c, auth.user.id, "githubDisconnect", detail);
    });
    return c.body(null, 204);
  });
}
