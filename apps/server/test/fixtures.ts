import {
  Agent,
  CreatedAgentToken,
  CreatedInvite,
  Project,
  type ProjectRole,
  type WorkspaceRole,
} from "@resolay/schema";
import { expect } from "vitest";
import { prepareSetup } from "../src/auth/setup.ts";
import { database } from "../src/db/client.ts";
import {
  appFor,
  type Credentials,
  send,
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

export async function setUpWorkspace(): Promise<Workspace> {
  const testDatabase = await createDatabase();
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
  as: Credentials = admin,
): Promise<Agent> {
  const sent = await send(app, "POST", "/api/v1/agents", {
    as,
    body: { handle, displayName: handle },
  });
  expect(sent.status).toBe(201);
  return Agent.parse(sent.body);
}

export const agentScopes = ["read", "tasks:write", "comments:write"];

export async function agentToken(
  { app, admin }: Workspace,
  agentId: string,
  as: Credentials = admin,
  scopes: string[] = agentScopes,
): Promise<Credentials> {
  const sent = await send(app, "POST", `/api/v1/agents/${agentId}/tokens`, {
    as,
    body: { name: "test", scopes },
  });
  expect(sent.status).toBe(201);
  return { kind: "token", secret: CreatedAgentToken.parse(sent.body).secret };
}

export async function personalToken(
  { app }: Workspace,
  as: Credentials,
  scopes: string[],
): Promise<Credentials> {
  const sent = await send(app, "POST", "/api/v1/me/tokens", {
    as,
    body: { name: "test", scopes },
  });
  expect(sent.status).toBe(201);
  return { kind: "token", secret: (sent.body as { secret: string }).secret };
}
