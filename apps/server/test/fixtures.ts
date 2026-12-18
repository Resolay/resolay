import {
  CreateAgent,
  CreatedAgent,
  CreatedInvite,
  OAuthError,
  OAuthTokenResponse,
  Project,
  type ProjectRole,
  User,
  type WorkspaceRole,
} from "@resolay/schema";
import { expect } from "vitest";
import { prepareSetup } from "../src/auth/setup.ts";
import { createAgent } from "../src/db/agents.ts";
import { database } from "../src/db/client.ts";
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

export async function turnPasswordSignInOff(
  workspace: Workspace,
): Promise<void> {
  await addIdentityProvider(workspace, "switch-off");
  const sent = await send(workspace.app, "PATCH", "/api/v1/admin/auth-policy", {
    as: workspace.admin,
    body: { passwordSignIn: false },
  });
  expect(sent.body).toEqual({ passwordSignIn: false });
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
  return {
    credentials: session(sent),
    id: (sent.body as { id: string }).id,
  };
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
        issuer: `https://${slug}.example.test/`,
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
