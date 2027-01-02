import { randomBytes } from "node:crypto";
import {
  AuthorizationServerMetadata,
  createAgentRoute,
  Me,
  OAuthRegisteredClient,
  OAuthTokenResponse,
  ProtectedResourceMetadata,
  setProjectMemberRoute,
  updateUserRoute,
} from "@resolay/schema";
import { serverUrl, uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import {
  callMcp,
  clientAuthorization,
  json,
  loopbackCallback,
  pkce,
  testClient,
} from "./mcp-client.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use({ ...unrecorded, viewport: { width: 390, height: 844 } });

async function discover(mcpUrl: string) {
  const challenge = await callMcp(mcpUrl);
  expect(challenge.status).toBe(401);
  const [, resourceMetadata] =
    /resource_metadata="([^"]+)"/.exec(
      challenge.headers.get("www-authenticate") ?? "",
    ) ?? [];
  if (resourceMetadata === undefined) {
    throw new Error("The 401 of /mcp names its resource metadata");
  }
  const resource = ProtectedResourceMetadata.parse(
    await json(resourceMetadata),
  );
  const [issuer] = resource.authorization_servers;
  if (issuer === undefined) throw new Error("The resource names its issuer");
  const server = AuthorizationServerMetadata.parse(
    await json(new URL("/.well-known/oauth-authorization-server", issuer).href),
  );
  return { resource: resource.resource, issuer, server };
}

test("a test client that knows only the /mcp URL registers, sends the person to sign in and approve on a consent page that cannot be framed and describes Full access as everything the tools that write do, and calls whoami through /mcp as that person", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const mcpUrl = new URL("/mcp", serverUrl).href;
  const { resource, issuer, server } = await discover(mcpUrl);
  expect(resource).toBe(mcpUrl);
  if (server.registration_endpoint === undefined) {
    throw new Error("The e2e server turns client registration on");
  }

  const callback = await loopbackCallback();
  try {
    const client = OAuthRegisteredClient.parse(
      await json(server.registration_endpoint, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Test client",
          redirect_uris: [callback.redirectUri],
          token_endpoint_auth_method: "none",
        }),
      }),
    );
    const { verifier, challenge } = pkce();
    const state = randomBytes(16).toString("base64url");
    const authorize = new URL(server.authorization_endpoint);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: callback.redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      resource,
      scope: "read write",
    }).toString();

    await page.goto(authorize.href);
    await expect(page).toHaveURL(/\/sign-in\?redirect=/);
    await page.getByLabel("Email").fill(reader.credentials.email);
    await page.getByLabel("Password").fill(reader.credentials.password);
    const landing = page.waitForResponse(
      (response) => response.request().isNavigationRequest() && response.ok(),
    );
    await page.getByRole("button", { name: "Sign in" }).click();

    expect((await landing).headers()["content-security-policy"]).toContain(
      "frame-ancestors 'none'",
    );
    await expect(page).toHaveURL(/\/oauth\/consent\?/);
    await expect(
      page.getByRole("heading", { name: "Connect Test client to Resolay" }),
    ).toBeVisible();
    const redirectHost = new URL(callback.redirectUri).host;
    for (const shown of [
      "registered",
      redirectHost,
      reader.user.displayName,
      reader.user.email,
      `This app receives the approval on this device (${redirectHost}). Approve only if you started this connection.`,
    ]) {
      await expect(page.getByText(shown, { exact: true })).toBeVisible();
    }
    await expect(
      page.getByRole("radio", { name: "Full access" }),
    ).not.toBeChecked();
    await expect(
      page.getByRole("radio", { name: "Full access" }),
    ).toHaveAccessibleDescription(
      "Read what your account can see; create and update tasks, projects, initiatives, milestones, and task labels; create and settle commitments; create, edit, and delete comments; and mark notifications.",
    );
    await expect(page.getByRole("radio", { name: "Read only" })).toBeChecked();
    await page.getByRole("radio", { name: "Full access" }).check();
    await expectNoHorizontalScroll(page);
    await page.getByRole("button", { name: "Approve" }).click();

    const answer = await callback.answer;
    expect(answer.get("state")).toBe(state);
    expect(answer.get("iss")).toBe(issuer);
    const code = answer.get("code");
    if (code === null) throw new Error("The approval carries a code");

    const tokens = OAuthTokenResponse.parse(
      await json(server.token_endpoint, {
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: callback.redirectUri,
          client_id: client.client_id,
          code_verifier: verifier,
          resource,
        }),
      }),
    );
    expect(tokens).toMatchObject({
      token_type: "Bearer",
      expires_in: 86_400,
      scope: "read write",
    });
    expect(tokens.access_token).toMatch(/^rso_/);
    expect(tokens.refresh_token).toMatch(/^rsr_/);

    const whoami = await callMcp(mcpUrl, `Bearer ${tokens.access_token}`);
    expect(whoami.status).toBe(200);
    const { result } = (await whoami.json()) as {
      result: { structuredContent: unknown };
    };
    expect(Me.parse(result.structuredContent)).toMatchObject({
      kind: "human",
      id: reader.user.id,
      displayName: reader.user.displayName,
      scopes: ["read", "tasks:write", "comments:write"],
    });
  } finally {
    callback.listener.close();
  }
});

test("a workspace admin must choose who a client acts as before Approve works, and one connected as an agent is that agent with its Teams and Read only access, while a member is offered no agent", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const approver = await newReader(api, project);
  const suffix = uniqueSuffix();
  const agent = await api.request(createAgentRoute, {
    body: { handle: `coder-${suffix}`, displayName: `Coder ${suffix}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const client = await testClient("Test client");
  try {
    await signIn(page, approver.credentials);
    const consentPage = clientAuthorization(
      client.clientId,
      client.redirectUri,
      pkce().challenge,
    ).href;
    await page.goto(consentPage);
    const connectAs = page.getByRole("group", { name: "Connect as" });
    await expect(page.getByRole("button", { name: "Approve" })).toBeEnabled();
    await expect(connectAs).toHaveCount(0);

    await api.request(updateUserRoute, {
      params: { id: approver.user.id },
      body: { role: "admin" },
    });
    const tokens = await client.connect(page, "/mcp", async () => {
      const approve = page.getByRole("button", { name: "Approve" });
      await expect(approve).toBeDisabled();
      await expect(connectAs.getByRole("radio", { checked: true })).toHaveCount(
        0,
      );
      await connectAs
        .getByRole("radio", { name: `@${agent.handle} Agent` })
        .check();
      await expect(approve).toHaveText(`Approve as @${agent.handle}`);
      await expect(approve).toBeEnabled();
      await expect(
        page.getByText(`${project.name} (${project.key})`, { exact: true }),
      ).toBeVisible();
      const readOnly = page.getByRole("radio", { name: "Read only" });
      await expect(readOnly).toBeChecked();
      await expect(readOnly).toHaveAccessibleDescription(
        `Read what @${agent.handle} can see, and change nothing.`,
      );
      await expectNoHorizontalScroll(page);
    });

    expect(tokens.scope).toBe("read");
    const whoami = await callMcp(
      new URL("/mcp", serverUrl).href,
      `Bearer ${tokens.access_token}`,
    );
    expect(whoami.status).toBe(200);
    const { result } = (await whoami.json()) as {
      result: { structuredContent: unknown };
    };
    expect(Me.parse(result.structuredContent)).toMatchObject({
      kind: "agent",
      id: agent.id,
      scopes: ["read"],
      projects: [{ key: project.key }],
    });
  } finally {
    client.close();
  }
});
