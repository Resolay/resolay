import { randomBytes } from "node:crypto";
import {
  CreateAgent,
  CreatedAgent,
  CreatedInvite,
  Email,
  Handle,
  type McpEndpoint,
  OAuthError,
  OAuthTokenResponse,
  oauthAuthorizationRequestMaxLength,
  Project,
  type ProjectRole,
  type TeamVisibility,
  User,
  type WorkspaceRole,
} from "@resolay/schema";
import { sql } from "drizzle-orm";
import { expect } from "vitest";
import {
  type Access,
  grantScopesOf,
  tokenScopesOf,
} from "../src/auth/oauth/access.ts";
import { accessTokenLifetimeSeconds } from "../src/auth/oauth/grants.ts";
import { prepareSetup } from "../src/auth/setup.ts";
import { freshToken, newRefreshToken } from "../src/auth/tokens.ts";
import { createAgent } from "../src/db/agents.ts";
import { database, one } from "../src/db/client.ts";
import {
  apiToken,
  oauthClient,
  oauthGrant,
  oauthRefreshToken,
} from "../src/db/schema.ts";
import { createUser } from "../src/db/users.ts";
import {
  appFor,
  type Credentials,
  type Sent,
  send,
  sendForm,
  session,
  type TestApp,
} from "./client.ts";
import { createDatabase, type TestDatabase } from "./database.ts";

export const adminPassword = "correct horse battery staple";
export const memberPassword = "member password 12345";

export type Workspace = TestDatabase & {
  app: TestApp;
  admin: Credentials;
};

export async function setUpWorkspace(
  migrated?: TestDatabase,
): Promise<Workspace> {
  const testDatabase = migrated ?? (await createDatabase());
  const app = appFor(testDatabase);
  const token = await prepareSetup(database(testDatabase.pool), null);
  const sent = await send(app, "POST", "/api/v1/setup", {
    body: {
      token,
      workspaceName: "Acme",
      admin: {
        email: "root@example.com",
        handle: "root",
        displayName: "Root",
        password: adminPassword,
      },
    },
  });
  expect(sent.status).toBe(201);
  return { ...testDatabase, app, admin: session(sent) };
}

export async function passwordSignInNow({
  app,
  admin,
}: Workspace): Promise<unknown> {
  const read = await send(app, "GET", "/api/v1/workspace", { as: admin });
  return (read.body as { passwordSignIn: unknown }).passwordSignIn;
}

export async function linkOwner(
  workspace: Workspace,
  handle = "linked-owner",
): Promise<string> {
  const email = Email.parse(`${handle}@example.test`);
  const { rows } = await workspace.pool.query<{ id: string }>(
    "SELECT actor_id AS id FROM app_user WHERE email = $1",
    [email],
  );
  let id = rows[0]?.id;
  if (id === undefined) {
    const added = await createUser(database(workspace.pool), {
      email,
      emailTrusted: true,
      handle: Handle.parse(handle),
      displayName: handle,
      role: "admin",
      owner: true,
      passwordHash: "never checked",
      breakGlass: false,
    });
    if (!added.created) throw new Error(added.conflict);
    id = added.user.id;
  }
  await workspace.pool.query(
    "INSERT INTO user_identity (user_id, provider_id, subject) SELECT $1, id, $2 FROM identity_provider WHERE enabled ON CONFLICT DO NOTHING",
    [id, handle],
  );
  return id;
}

export async function withSessionsThatStay(
  workspace: Workspace,
): Promise<void> {
  await linkOwner(workspace);
  await workspace.pool.query("UPDATE web_session SET opened_with = 'sso'");
}

export async function turnPasswordSignInOff(
  workspace: Workspace,
): Promise<void> {
  await addIdentityProvider(workspace, "switch-off");
  await withSessionsThatStay(workspace);
  const sent = await send(workspace.app, "PATCH", "/api/v1/admin/auth-policy", {
    as: workspace.admin,
    body: { passwordSignIn: false },
  });
  expect(sent.body).toMatchObject({ passwordSignIn: false, sessionsEnded: 0 });
}

export async function adminId(workspace: Workspace): Promise<string> {
  const sent = await send(workspace.app, "GET", "/api/v1/me", {
    as: workspace.admin,
  });
  return User.parse(sent.body).id;
}

export async function invite(
  { app, admin }: Workspace,
  email: string,
  role: WorkspaceRole = "member",
): Promise<string> {
  const sent = await send(app, "POST", "/api/v1/invites", {
    as: admin,
    body: { email, role },
  });
  expect(sent.status).toBe(201);
  const url = new URL(CreatedInvite.parse(sent.body).url);
  return new URLSearchParams(url.hash.slice(1)).get("token") as string;
}

export async function addUser(
  workspace: Workspace,
  handle: string,
  role: WorkspaceRole = "member",
  email = `${handle}@example.com`,
  owner = role === "admin",
): Promise<{ credentials: Credentials; id: string }> {
  const token = await invite(workspace, email, role);
  const sent = await send(
    workspace.app,
    "POST",
    `/api/v1/invite-tokens/${token}/accept`,
    {
      body: { handle, displayName: handle, password: memberPassword },
    },
  );
  expect(sent.status).toBe(201);
  const { id } = sent.body as { id: string };
  if (owner) {
    await workspace.pool.query(
      "UPDATE app_user SET owner = true WHERE actor_id = $1",
      [id],
    );
  }
  return { credentials: session(sent), id };
}

export async function addIdentityProvider(
  { app, admin }: Workspace,
  slug = "corp",
  enabled = true,
): Promise<string> {
  const sent = await send(app, "POST", "/api/v1/admin/identity-providers", {
    as: admin,
    body: {
      preset: "generic-oidc",
      slug,
      displayName: slug,
      enabled,
      fields: {
        issuer: `https://203.0.113.20/${slug}/`,
        clientId: "resolay-client",
        clientSecret: "client-secret-value",
      },
    },
  });
  expect(sent.status).toBe(201);
  return (sent.body as { id: string }).id;
}

export async function createProject(
  { app }: Workspace,
  as: Credentials,
  key: string,
): Promise<Project> {
  const sent = await send(app, "POST", "/api/v1/projects", {
    as,
    body: { key, name: `${key} project` },
  });
  expect(sent.status).toBe(201);
  return Project.parse(sent.body);
}

export function changeVisibility(
  { app }: Workspace,
  as: Credentials,
  key: string,
  visibility: TeamVisibility,
): Promise<Sent> {
  return send(app, "PATCH", `/api/v1/teams/${key}`, {
    as,
    body: { visibility },
  });
}

export async function joinAsOwner({ app, admin }: Workspace, key: string) {
  const sent = await send(app, "POST", `/api/v1/teams/${key}/join`, {
    as: admin,
  });
  expect(sent.status, sent.text).toBe(204);
}

export async function setMember(
  { app, admin }: Workspace,
  key: string,
  actorId: string,
  role: ProjectRole = "member",
  as: Credentials = admin,
): Promise<void> {
  const sent = await send(
    app,
    "PUT",
    `/api/v1/projects/${key}/members/${actorId}`,
    { as, body: { role } },
  );
  expect([200, 201]).toContain(sent.status);
}

export async function addAgent(
  { app, admin }: Workspace,
  handle: string,
): Promise<CreatedAgent> {
  const sent = await send(app, "POST", "/api/v1/agents", {
    as: admin,
    body: { handle, displayName: handle },
  });
  expect(sent.status).toBe(201);
  return CreatedAgent.parse(sent.body);
}

export async function addAgentCreatedBy(
  { pool }: Workspace,
  member: { id: string },
  handle: string,
): Promise<CreatedAgent> {
  const created = await createAgent(
    database(pool),
    member.id,
    CreateAgent.parse({ handle, displayName: handle }),
  );
  if (created === "handle-taken") throw new Error(`${handle} is taken`);
  return { ...created.agent, clientSecret: created.clientSecret };
}

export const agentScopes = ["read", "tasks:write", "comments:write"];

export type ClientCredentials = Pick<CreatedAgent, "clientId" | "clientSecret">;

export function basicAuthorization({
  clientId,
  clientSecret,
}: ClientCredentials): string {
  const pair = `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`;
  return `Basic ${Buffer.from(pair).toString("base64")}`;
}

export function requestToken(
  { app }: Pick<Workspace, "app">,
  client: ClientCredentials,
  fields: Record<string, string>,
  peer?: string,
  headers: Record<string, string> = {},
): Promise<Sent> {
  return sendForm(
    app,
    "/oauth/token",
    fields,
    { ...headers, authorization: basicAuthorization(client) },
    peer,
  );
}

export async function agentToken(
  workspace: Pick<Workspace, "app">,
  client: ClientCredentials,
  scopes: string[] = agentScopes,
): Promise<Credentials & { kind: "token" }> {
  const sent = await requestToken(workspace, client, {
    grant_type: "client_credentials",
    scope: scopes.join(" "),
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return {
    kind: "token",
    secret: OAuthTokenResponse.parse(sent.body).access_token,
  };
}

export function oauthRefused(
  sent: Sent,
  status: 400 | 401 | 429,
  error: OAuthError["error"],
): void {
  expect(
    [sent.status, OAuthError.parse(sent.body).error],
    JSON.stringify(sent.body),
  ).toEqual([status, error]);
}

export type OAuthToken = Credentials & {
  kind: "token";
  grantId: string;
  agentId: string | null;
  clientId: string;
  clientName: string;
};

export async function oauthToken(
  { pool }: Pick<Workspace, "pool">,
  userId: string,
  {
    resource = "/mcp",
    access = resource === "/mcp" ? "full" : "read",
    clientId = randomBytes(16).toString("hex"),
    clientName = "Test client",
    agentId = null,
  }: {
    resource?: McpEndpoint;
    access?: Access;
    clientId?: string;
    clientName?: string;
    agentId?: string | null;
  } = {},
): Promise<OAuthToken> {
  const db = database(pool);
  await db
    .insert(oauthClient)
    .values({
      id: clientId,
      name: clientName,
      redirectUris: ["http://127.0.0.1/callback"],
      authMethod: "none",
      registration: "dynamic",
    })
    .onConflictDoNothing();
  const grant = one(
    await db
      .insert(oauthGrant)
      .values({
        userId,
        agentId,
        clientId,
        resource,
        scopes: grantScopesOf[access],
      })
      .returning({ id: oauthGrant.id }),
  );
  const { secret, stored } = freshToken("access");
  await db.insert(apiToken).values({
    ...stored,
    kind: agentId ? "agent" : "human",
    actorId: agentId ?? userId,
    grantId: grant.id,
    scopes: tokenScopesOf[access],
    expiresAt: sql`now() + make_interval(secs => ${accessTokenLifetimeSeconds})`,
  });
  await db.insert(oauthRefreshToken).values({
    hash: newRefreshToken().hash,
    grantId: grant.id,
    expiresAt: sql`now() + interval '1 day'`,
  });
  return {
    kind: "token",
    secret,
    grantId: grant.id,
    agentId,
    clientId,
    clientName,
  };
}

export async function longestAuthorizationRequest({
  pool,
}: Pick<Workspace, "pool">): Promise<string> {
  const clientId = randomBytes(16).toString("hex");
  const redirectUri = "http://127.0.0.1/callback";
  await database(pool)
    .insert(oauthClient)
    .values({
      id: clientId,
      name: "Test client",
      redirectUris: [redirectUri],
      authMethod: "none",
      registration: "dynamic",
    });
  const path = `/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: randomBytes(32).toString("base64url"),
    code_challenge_method: "S256",
    state: "",
  })}`;
  return `${path}${"\\".repeat(oauthAuthorizationRequestMaxLength - path.length)}`;
}

export async function personalToken(
  { app }: Workspace,
  as: Credentials,
  scopes: string[],
): Promise<Credentials & { kind: "token" }> {
  const sent = await send(app, "POST", "/api/v1/me/tokens", {
    as,
    body: { name: "test", scopes },
  });
  expect(sent.status).toBe(201);
  return { kind: "token", secret: (sent.body as { secret: string }).secret };
}
