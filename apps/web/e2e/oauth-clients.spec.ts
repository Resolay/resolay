import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CreatedAdminOAuthClient,
  OAuthTokenResponse,
  setupRoute,
} from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import { loopbackTls } from "../../server/test/loopback-certificate.ts";
import { answered } from "./api.ts";
import { admin, serverUrl, setupToken, workspaceName } from "./instance.ts";
import {
  callMcp,
  chooseFullAccess,
  clientAuthorization,
  connectOAuthClient,
  loopbackCallback,
  pkce,
  testClient,
} from "./mcp-client.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { claimPort, startInstance } from "./start-instance.ts";
import { expect, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use(unrecorded);

const clientsEndpoint = /^\/api\/v1\/admin\/oauth-clients$/;
const clientEndpoint = /^\/api\/v1\/admin\/oauth-clients\/[0-9a-f]{32}$/;
const policyEndpoint = /^\/api\/v1\/admin\/oauth-client-policy$/;
const approvalEndpoint = /^\/api\/v1\/admin\/oauth-client-approvals\/[^/]+$/;
const localRedirectWarning =
  "This redirect URI reaches any app on the person's device. Approve connections only from apps you trust.";

test("an admin sees that dynamic client registration is on and cannot change it here", async ({
  page,
}) => {
  await signIn(page, admin);
  const status = answered(page, "GET", policyEndpoint);
  await page.goto("/settings/admin/oauth-clients");
  expect((await status).status()).toBe(200);
  await expect(
    page.getByText("Dynamic client registration", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("On", { exact: true })).toBeVisible();
  await expect(
    page.getByText(
      "On. MCP clients may register themselves at /oauth/register without signing in, because the server sets RESOLAY_OAUTH_CLIENT_REGISTRATION=on. Dynamic client registration is deprecated in the MCP authorization specification revision 2026-07-28. To turn it off, remove the variable and restart the server; clients that already registered keep working.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    page.getByRole("switch", { name: "Dynamic client registration" }),
  ).toHaveCount(0);
});

test("configured registration stays off when lifting the mode while OAuth sign-in is unavailable", async ({
  page,
}) => {
  await signIn(page, admin);
  let registeredClientsOnly = true;
  await page.route("**/api/v1/admin/oauth-client-policy", async (route) => {
    if (route.request().method() === "PATCH") registeredClientsOnly = false;
    await route.fulfill({
      json: {
        registeredClientsOnly,
        refusedInMode: { grants: 0, people: 0 },
        allowList: { registeredClients: 0, approvedDocuments: 0 },
        dynamicRegistration: {
          configured: true,
          accepting: false,
          acceptsWhenAnyClient: false,
        },
      },
    });
  });
  await page.goto("/settings/admin/oauth-clients");
  await expect(
    page.getByText(
      "Off. The server sets RESOLAY_OAUTH_CLIENT_REGISTRATION=on, but OAuth sign-in needs an https public URL, so MCP clients cannot register. Dynamic client registration is deprecated in the MCP authorization specification revision 2026-07-28.",
      { exact: true },
    ),
  ).toBeVisible();
  const mode = page.getByRole("switch", {
    name: "Only OAuth clients allowed by an admin",
  });
  await expect(mode).toBeChecked();
  const readBeforeLift = answered(page, "GET", policyEndpoint);
  await mode.click();
  expect((await readBeforeLift).status()).toBe(200);
  const dialog = page.getByRole("dialog", {
    name: "Allow any MCP client again?",
  });
  await expect(
    dialog.getByText("Dynamic client registration stays off."),
  ).toBeVisible();
  const lifted = answered(page, "PATCH", policyEndpoint);
  await dialog.getByRole("button", { name: "Turn off", exact: true }).click();
  const response = await lifted;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toEqual({
    registeredClientsOnly: false,
    dynamicRegistrationResumes: false,
  });
  await expect(mode).not.toBeChecked();
});

test("an admin copies a new client secret once, sees its connection, and disables it", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page, admin);
  await page.goto("/settings/admin/oauth-clients");
  const name = `Confidential client ${randomBytes(4).toString("hex")}`;
  const callback = await loopbackCallback();
  try {
    await page.getByRole("button", { name: "New OAuth client" }).click();
    const registration = page.getByRole("dialog", { name: "New OAuth client" });
    await registration.getByLabel("Name").fill(name);
    await registration.getByLabel("Redirect URIs").fill(callback.redirectUri);
    await expect(registration.getByText(localRedirectWarning)).toBeVisible();
    await registration.getByRole("radio", { name: "Confidential" }).check();
    await expect(registration.getByText(localRedirectWarning)).toHaveCount(0);
    await expect(registration.getByLabel("Sends its secret in")).toHaveValue(
      "client_secret_basic",
    );
    const created = answered(page, "POST", clientsEndpoint);
    await registration
      .getByRole("button", { name: "Register", exact: true })
      .click();
    const response = await created;
    expect(response.status()).toBe(201);
    const client = CreatedAdminOAuthClient.parse(await response.json());
    if (client.clientSecret === null)
      throw new Error("Expected a confidential client secret");

    await expect(page.getByRole("heading", { name })).toBeVisible();
    const shownOnce = page.getByRole("status", { name: "Client secret" });
    await expect(
      shownOnce.getByText(
        "Copy the client secret now. You will not see it again.",
      ),
    ).toBeVisible();
    const copy = shownOnce.getByRole("button", { name: "Copy client secret" });
    await copy.click();
    await expect(copy).toHaveText("Copied");
    expect(
      await page.evaluate(
        async (secret) => (await navigator.clipboard.readText()) === secret,
        client.clientSecret,
      ),
    ).toBe(true);
    await page.reload();
    await expect(page.getByRole("heading", { name })).toBeVisible();
    await expect(shownOnce).toHaveCount(0);
    const settings = page.getByRole("navigation", { name: "Settings" });
    await expect(
      settings.getByRole("link", { name: "OAuth clients", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    await page
      .getByRole("navigation", { name: "Breadcrumb" })
      .getByRole("link", { name: "OAuth clients", exact: true })
      .click();
    await expect(page.getByRole("row").filter({ hasText: name })).toContainText(
      "Confidential",
    );

    const { verifier, challenge } = pkce();
    const authorize = new URL("/oauth/authorize", serverUrl);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: client.id,
      redirect_uri: callback.redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    await page.goto(authorize.href);
    await expect(
      page.getByText("registered by an admin", { exact: true }),
    ).toBeVisible();
    await chooseFullAccess(page);
    await page.getByRole("button", { name: "Approve" }).click();
    const code = (await callback.answer).get("code");
    if (code === null) throw new Error("Expected an authorization code");
    const exchange = await fetch(new URL("/oauth/token", serverUrl), {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${client.id}:${client.clientSecret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: callback.redirectUri,
        code_verifier: verifier,
      }),
    });
    expect(exchange.status).toBe(200);
    const tokens = OAuthTokenResponse.parse(await exchange.json());

    await page.goto("/settings/admin/oauth-clients");
    const row = page.getByRole("row").filter({ hasText: name });
    await expect(row).toContainText("1 grant, 1 approver");
    await row.getByRole("link", { name }).click();
    await expect(page.getByRole("heading", { name })).toBeVisible();
    const counts = answered(page, "GET", clientEndpoint);
    await page.getByRole("button", { name: "Disable client" }).click();
    expect((await counts).status()).toBe(200);
    const disable = page.getByRole("dialog", { name: `Disable ${name}?` });
    await expect(disable).toContainText(
      "1 grant of 1 approver ends at once, and its tokens stop working. Nobody can connect with this client while it is disabled. Enabling it again does not bring the connections back.",
    );
    await expect(disable.getByRole("button", { name: "Cancel" })).toBeFocused();
    const disabled = answered(page, "PATCH", clientEndpoint);
    await disable.getByRole("button", { name: "Disable client" }).click();
    expect((await disabled).status()).toBe(200);
    await expect(
      page.getByRole("button", { name: "Enable client" }),
    ).toBeVisible();
    await expect(page.getByText("0 grants, 0 approvers")).toBeVisible();
    expect(
      (
        await callMcp(
          new URL("/mcp", serverUrl).href,
          `Bearer ${tokens.access_token}`,
        )
      ).status,
    ).toBe(401);
  } finally {
    callback.listener.close();
  }
});

test("a member sees Not found in OAuth clients and client detail", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await signIn(page, reader.credentials);
  for (const path of [
    "/settings/admin/oauth-clients",
    "/settings/admin/oauth-clients/00000000000000000000000000000000",
  ]) {
    await page.goto(path);
    await expect(
      page.getByRole("heading", { name: "Not found" }),
    ).toBeVisible();
  }
});

test("a public client shows a warning for each local redirect in its form and detail", async ({
  page,
}) => {
  await signIn(page, admin);
  await page.goto("/settings/admin/oauth-clients");
  await page.getByRole("button", { name: "New OAuth client" }).click();
  const dialog = page.getByRole("dialog", { name: "New OAuth client" });
  const name = `Public client ${randomBytes(4).toString("hex")}`;
  await dialog.getByLabel("Name").fill(name);
  const redirects = dialog.getByLabel("Redirect URIs");
  await redirects.fill("http://client.example.test/callback");
  const refused = answered(page, "POST", clientsEndpoint);
  await dialog.getByRole("button", { name: "Register", exact: true }).click();
  expect((await refused).status()).toBe(400);
  await expect(redirects).toHaveAttribute("aria-invalid", "true");
  await redirects.fill(
    [
      "http://127.0.0.1:33418/callback",
      "https://localhost/callback",
      "com.example.app:/callback",
      "https://client.example.test/callback",
    ].join("\n"),
  );
  await expect(dialog.getByText(localRedirectWarning)).toHaveCount(3);
  const registered = answered(page, "POST", clientsEndpoint);
  await dialog.getByRole("button", { name: "Register", exact: true }).click();
  expect((await registered).status()).toBe(201);
  await expect(page.getByRole("heading", { name })).toBeVisible();
  await expect(page.getByText(localRedirectWarning)).toHaveCount(3);
  await expect(page.getByRole("status", { name: "Client secret" })).toHaveCount(
    0,
  );
});

test("an admin limits MCP sign-in, scopes a metadata approval, and ends its connections", async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const temp = mkdtempSync(join(tmpdir(), "resolay-approval-e2e-"));
  const cert = join(temp, "ca.pem");
  writeFileSync(cert, loopbackTls.cert);
  const port = await claimPort(0);
  const base = new URL(`http://127.0.0.1:${port}`);
  const instance = await startInstance({
    port,
    publicUrl: base,
    setupToken,
    extraCaCerts: cert,
  });
  const context = await browser.newContext({ baseURL: base.origin });
  const first = await loopbackCallback();
  const second = await loopbackCallback();
  const secondUri = second.redirectUri.replace("/callback", "/other");
  const name = "Document client";
  const redirectUris = [first.redirectUri];
  let clientId = "";
  const document = createHttpsServer(loopbackTls, (_request, response) => {
    response.writeHead(200, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    response.end(
      JSON.stringify({
        client_id: clientId,
        client_name: name,
        redirect_uris: redirectUris,
      }),
    );
  });
  document.listen(0, "127.0.0.1");
  let dynamic: Awaited<ReturnType<typeof testClient>> | undefined;
  try {
    await once(document, "listening");
    clientId = `https://127.0.0.1:${(document.address() as AddressInfo).port}/client.json`;
    const setup = createClient({
      baseUrl: base.origin,
      headers: { origin: base.origin },
    });
    await setup.request(setupRoute, {
      body: { token: setupToken, workspaceName, admin },
    });
    const page = await context.newPage();
    await signIn(page, admin);
    dynamic = await testClient("Self-registered client", base);
    const old = await dynamic.connect(page);
    const mcp = new URL("/mcp", base).href;
    expect((await callMcp(mcp, `Bearer ${old.access_token}`)).status).toBe(200);

    await page.goto("/settings/admin/oauth-clients");
    const mode = page.getByRole("switch", {
      name: "Only OAuth clients allowed by an admin",
    });
    const registration = page.getByRole("definition").filter({
      hasText: /^(On|Off|Paused)$/,
    });
    const readPolicy = answered(page, "GET", policyEndpoint);
    await mode.click();
    expect((await readPolicy).status()).toBe(200);
    const turnOn = page.getByRole("dialog", {
      name: "Turn on Only OAuth clients allowed by an admin?",
    });
    await expect(turnOn.getByText(/^1 grant of 1 approver/)).toBeVisible();
    await expect(
      turnOn.getByText(
        "Dynamic client registration stops accepting while this is on.",
      ),
    ).toBeVisible();
    await expect(
      turnOn.getByText(/^No OAuth client is registered/),
    ).toBeVisible();
    await expect(turnOn.getByRole("button", { name: "Cancel" })).toBeFocused();
    const enabled = answered(page, "PATCH", policyEndpoint);
    await turnOn.getByRole("button", { name: "Turn on" }).click();
    expect((await enabled).status()).toBe(200);
    await expect(registration).toHaveText("Paused");
    expect((await callMcp(mcp, `Bearer ${old.access_token}`)).status).toBe(401);

    await page.goto("/settings/account/security");
    await expect(
      page.getByText("A workspace admin does not allow this app now."),
    ).toBeVisible();
    await expect(
      page.getByRole("button", {
        name: /Revoke access for Self-registered client/,
      }),
    ).toBeVisible();
    await page.goto("/settings/admin/oauth-clients");
    await page
      .getByRole("button", { name: "Approve metadata document" })
      .click();
    const added = page.getByRole("dialog", {
      name: "Approve metadata document",
    });
    await added.getByLabel("Client ID URL").fill(clientId);
    const fetched = answered(
      page,
      "POST",
      /^\/api\/v1\/admin\/oauth-client-approvals\/preview$/,
    );
    await added.getByRole("button", { name: "Fetch document" }).click();
    expect((await fetched).status()).toBe(200);
    await expect(added.getByText(name, { exact: true })).toBeVisible();
    await expect(
      added.getByText(new URL(clientId).host, { exact: true }),
    ).toBeVisible();
    await expect(
      added.getByText(first.redirectUri, { exact: true }),
    ).toBeVisible();
    await expect(added.getByText(localRedirectWarning)).toBeVisible();
    await expect(
      added
        .getByRole("group", { name: "Maximum access" })
        .getByRole("radio", { name: "Read & Write" }),
    ).toBeChecked();
    const created = answered(
      page,
      "POST",
      /^\/api\/v1\/admin\/oauth-client-approvals$/,
    );
    await added.getByRole("button", { name: "Approve", exact: true }).click();
    expect((await created).status()).toBe(201);
    await expect(page.getByRole("link", { name })).toBeVisible();

    const allowed = await connectOAuthClient(
      page,
      clientId,
      first.redirectUri,
      "/mcp",
      base,
    );
    expect((await callMcp(mcp, `Bearer ${allowed.access_token}`)).status).toBe(
      200,
    );
    await page.goto("/settings/admin/oauth-clients");
    await page.getByRole("link", { name }).click();
    await page.getByRole("button", { name: "Disable approval" }).click();
    const single = page.getByRole("dialog", {
      name: `Disable the approval of ${name}?`,
    });
    await expect(single).toContainText(
      "1 grant of 1 approver ends at once, and its tokens stop working.",
    );
    await single.getByRole("button", { name: "Cancel" }).click();
    redirectUris.push(secondUri);
    const refused = await page.goto(
      clientAuthorization(clientId, secondUri, pkce().challenge, "/mcp", base)
        .href,
    );
    expect(refused?.status()).toBe(403);
    await expect(
      page.getByRole("heading", { name: "This app cannot connect" }),
    ).toBeVisible();
    await page.goto("/settings/admin/oauth-clients");
    await expect(
      page.getByText(
        "The document now lists 1 redirect URI that is not approved.",
      ),
    ).toBeVisible();
    await page.getByRole("link", { name }).click();
    const refetched = answered(
      page,
      "POST",
      /^\/api\/v1\/admin\/oauth-client-approvals\/preview$/,
    );
    await page.getByRole("button", { name: "Approve again" }).click();
    expect((await refetched).status()).toBe(200);
    const review = page.getByRole("dialog", { name: `Approve ${name} again?` });
    await expect(review.getByText(secondUri, { exact: true })).toBeVisible();
    await expect(review.getByText("New", { exact: true })).toBeVisible();
    const access = review.getByRole("group", { name: "Maximum access" });
    await access.getByRole("radio", { name: "Read only" }).check();
    await expect(
      review.getByText(
        "1 grant of 1 approver that can write is narrowed to read.",
      ),
    ).toBeVisible();
    await access.getByRole("radio", { name: "Read & Write" }).check();
    const approvedAgain = answered(
      page,
      "POST",
      /^\/api\/v1\/admin\/oauth-client-approvals$/,
    );
    await review.getByRole("button", { name: "Approve", exact: true }).click();
    expect((await approvedAgain).status()).toBe(200);
    await expect(review).toBeHidden();

    const newer = await connectOAuthClient(
      page,
      clientId,
      secondUri,
      "/mcp",
      base,
    );
    expect((await callMcp(mcp, `Bearer ${newer.access_token}`)).status).toBe(
      200,
    );
    await page.goto("/settings/admin/oauth-clients");
    await page.getByRole("link", { name }).click();
    await expect(page).toHaveURL(
      /\/settings\/admin\/oauth-clients\/approvals\/[^/]+$/,
    );
    redirectUris.splice(0, redirectUris.length, secondUri);
    await page.getByRole("button", { name: "Approve again" }).click();
    await review.getByRole("radio", { name: "Read only" }).check();
    await expect(review).toContainText(
      "1 grant of 1 approver through other redirect URIs ends at once.",
    );
    await expect(review).toContainText(
      "1 grant of 1 approver that can write is narrowed to read.",
    );
    await page.keyboard.press("Escape");
    await expect(review).toBeHidden();
    redirectUris.splice(0, redirectUris.length, first.redirectUri, secondUri);
    await expect(
      page
        .getByRole("navigation", { name: "Settings" })
        .getByRole("link", { name: "OAuth clients", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    const approvalBeforeDisable = answered(page, "GET", approvalEndpoint);
    const policyBeforeDisable = answered(page, "GET", policyEndpoint);
    await page.getByRole("button", { name: "Disable approval" }).click();
    expect((await approvalBeforeDisable).status()).toBe(200);
    expect((await policyBeforeDisable).status()).toBe(200);
    const disable = page.getByRole("dialog", {
      name: `Disable the approval of ${name}?`,
    });
    await expect(disable.getByText(/^2 grants of 1 approver/)).toBeVisible();
    const disabled = answered(
      page,
      "PATCH",
      /^\/api\/v1\/admin\/oauth-client-approvals\//,
    );
    await disable.getByRole("button", { name: "Disable approval" }).click();
    expect((await disabled).status()).toBe(200);
    await expect(
      page.getByText("The limit applies when the approval is enabled again."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Change maximum access" }).click();
    const disabledLimit = page.getByRole("dialog", {
      name: `Limit ${name} to Read only?`,
    });
    await expect(
      disabledLimit.getByText(
        "The limit applies when the approval is enabled again.",
      ),
    ).toBeVisible();
    await disabledLimit
      .getByRole("button", { name: "Limit to Read only" })
      .click();
    await expect(disabledLimit).toBeHidden();
    await page.getByRole("button", { name: "Change maximum access" }).click();
    const disabledRaise = page.getByRole("dialog", {
      name: `Allow Read & Write for ${name}?`,
    });
    await expect(disabledRaise).toContainText(
      "Read-only connections stay read-only. Each person who needs write access approves the app again.",
    );
    await expect(disabledRaise).not.toContainText(
      "The limit applies when the approval is enabled again.",
    );
    await disabledRaise
      .getByRole("button", { name: "Allow Read & Write" })
      .click();
    await expect(disabledRaise).toBeHidden();
    for (const tokens of [allowed, newer]) {
      expect((await callMcp(mcp, `Bearer ${tokens.access_token}`)).status).toBe(
        401,
      );
    }

    await page.goto("/settings/admin/oauth-clients");
    await expect(mode).toBeChecked();
    const readBeforeLift = answered(page, "GET", policyEndpoint);
    await mode.click();
    expect((await readBeforeLift).status()).toBe(200);
    const turnOff = page.getByRole("dialog", {
      name: "Allow any MCP client again?",
    });
    await expect(
      turnOff.getByText(
        /1 grant of 1 approver that have not expired work again/,
      ),
    ).toBeVisible();
    await expect(
      turnOff.getByText(
        /^Dynamic client registration accepts again, because the server sets RESOLAY_OAUTH_CLIENT_REGISTRATION=on/,
      ),
    ).toBeVisible();
    const reopened = answered(page, "PATCH", policyEndpoint);
    await turnOff
      .getByRole("button", { name: "Turn off and allow registration" })
      .click();
    expect((await reopened).status()).toBe(200);
    await expect(registration).toHaveText("On");
    expect((await callMcp(mcp, `Bearer ${old.access_token}`)).status).toBe(200);
  } finally {
    dynamic?.close();
    document.close();
    first.listener.close();
    second.listener.close();
    await context.close();
    await instance.stop();
    rmSync(temp, { recursive: true, force: true });
  }
});

test("an admin lowers an OAuth client's maximum and the person approves again to write after it is raised", async ({
  page,
  browser,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const memberContext = await browser.newContext({ baseURL: serverUrl.origin });
  const callback = await loopbackCallback();
  try {
    const member = await memberContext.newPage();
    await signIn(member, reader.credentials);
    await signIn(page, admin);
    await page.goto("/settings/admin/oauth-clients");
    const name = `Limited client ${randomBytes(4).toString("hex")}`;
    await page.getByRole("button", { name: "New OAuth client" }).click();
    const registration = page.getByRole("dialog", { name: "New OAuth client" });
    await registration.getByLabel("Name").fill(name);
    await registration.getByLabel("Redirect URIs").fill(callback.redirectUri);
    const choices = registration.getByRole("group", { name: "Maximum access" });
    await expect(
      choices.getByRole("radio", { name: "Read & Write" }),
    ).toBeChecked();
    await expect(
      choices.getByRole("radio", { name: "Read only" }),
    ).toBeVisible();
    const created = answered(page, "POST", clientsEndpoint);
    await registration
      .getByRole("button", { name: "Register", exact: true })
      .click();
    const response = await created;
    expect(response.status()).toBe(201);
    const client = CreatedAdminOAuthClient.parse(await response.json());
    await expect(page.getByRole("heading", { name })).toBeVisible();

    const old = await connectOAuthClient(
      member,
      client.id,
      callback.redirectUri,
    );
    expect(old.scope).toBe("read write");
    const change = page.getByRole("button", { name: "Change maximum access" });
    const counts = answered(page, "GET", clientEndpoint);
    await change.press("Enter");
    expect((await counts).status()).toBe(200);
    const lower = page.getByRole("dialog", {
      name: `Limit ${name} to Read only?`,
    });
    await expect(lower).toContainText(
      "1 grant of 1 approver that can write is narrowed to read at once. Raising the limit later does not give them write access again; each person approves the app again.",
    );
    await expect(lower.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(
      lower.getByRole("button", { name: "Limit to Read only" }),
    ).toBeFocused();
    const lowered = answered(page, "PATCH", clientEndpoint);
    await page.keyboard.press("Enter");
    expect((await lowered).status()).toBe(200);
    await expect(lower).toBeHidden();

    const read = await connectOAuthClient(
      member,
      client.id,
      callback.redirectUri,
      "/mcp",
      serverUrl,
      async () => {
        await expect(member.getByRole("radio")).toHaveCount(1);
        await expect(
          member.getByRole("radio", { name: "Read only" }),
        ).toBeChecked();
        await expect(
          member.getByText("A workspace admin allows this app to read only."),
        ).toBeVisible();
      },
    );
    expect(read.scope).toBe("read");
    const write = (token: string) =>
      callMcp(new URL("/mcp", serverUrl).href, `Bearer ${token}`, {
        name: "save_task",
        arguments: { projectId: project.id, title: "Write after approval" },
      });
    const refused = await write(read.access_token);
    expect(refused.status).toBe(403);
    expect(refused.headers.get("www-authenticate")).toContain(
      'error="insufficient_scope", scope="read write"',
    );

    await change.press("Enter");
    const raise = page.getByRole("dialog", {
      name: `Allow Read & Write for ${name}?`,
    });
    await expect(raise).toContainText(
      "Read-only connections stay read-only. Each person who needs write access approves the app again.",
    );
    await expect(raise.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(
      raise.getByRole("button", { name: "Allow Read & Write" }),
    ).toBeFocused();
    const raised = answered(page, "PATCH", clientEndpoint);
    await page.keyboard.press("Enter");
    expect((await raised).status()).toBe(200);
    await expect(raise).toBeHidden();
    expect((await write(read.access_token)).status).toBe(403);

    const authorization = clientAuthorization(
      client.id,
      callback.redirectUri,
      pkce().challenge,
    );
    await member.goto(authorization.href);
    await expect(
      member.getByRole("radio", { name: "Full access" }),
    ).toBeVisible();
    const full = await connectOAuthClient(
      member,
      client.id,
      callback.redirectUri,
    );
    expect(full.scope).toBe("read write");
    const saved = await write(full.access_token);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      result: {
        structuredContent: { task: { title: "Write after approval" } },
      },
    });
  } finally {
    callback.listener.close();
    await memberContext.close();
  }
});
