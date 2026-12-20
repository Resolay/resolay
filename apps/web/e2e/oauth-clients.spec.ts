import { randomBytes } from "node:crypto";
import { CreatedAdminOAuthClient, OAuthTokenResponse } from "@resolay/schema";
import { answered } from "./api.ts";
import { admin, serverUrl } from "./instance.ts";
import { callMcp, loopbackCallback, pkce } from "./mcp-client.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use(unrecorded);

const clientsEndpoint = /^\/api\/v1\/admin\/oauth-clients$/;
const clientEndpoint = /^\/api\/v1\/admin\/oauth-clients\/[0-9a-f]{32}$/;
const policyEndpoint = /^\/api\/v1\/admin\/oauth-client-policy$/;
const localRedirectWarning =
  "This redirect URI reaches any app on the person's device. Approve connections only from apps you trust.";

test("an admin sees that dynamic client registration is on and cannot change it here", async ({
  page,
}) => {
  await signIn(page, admin);
  const status = answered(page, "GET", policyEndpoint);
  await page.goto("/settings/api");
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
  await expect(page.getByRole("switch")).toHaveCount(0);
});

test("configured registration is off while OAuth sign-in is unavailable", async ({
  page,
}) => {
  await signIn(page, admin);
  await page.route("**/api/v1/admin/oauth-client-policy", (route) =>
    route.fulfill({
      json: { dynamicRegistration: { configured: true, accepting: false } },
    }),
  );
  await page.goto("/settings/api");
  await expect(
    page.getByText(
      "Off. The server sets RESOLAY_OAUTH_CLIENT_REGISTRATION=on, but OAuth sign-in needs an https public URL, so MCP clients cannot register. Dynamic client registration is deprecated in the MCP authorization specification revision 2026-07-28.",
      { exact: true },
    ),
  ).toBeVisible();
});

test("an admin copies a new client secret once, sees its connection, and disables it", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page, admin);
  await page.goto("/settings/api");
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
    await page.getByRole("link", { name: "API", exact: true }).last().click();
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

    await page.goto("/settings/api");
    const row = page.getByRole("row").filter({ hasText: name });
    await expect(row).toContainText("1 grants, 1 people");
    await row.getByRole("link", { name }).click();
    await expect(page.getByRole("heading", { name })).toBeVisible();
    const counts = answered(page, "GET", clientEndpoint);
    await page.getByRole("button", { name: "Disable client" }).click();
    expect((await counts).status()).toBe(200);
    const disable = page.getByRole("dialog", { name: `Disable ${name}?` });
    await expect(disable).toContainText(
      "1 grants of 1 people end at once, and their tokens stop working. Nobody can connect with this client while it is disabled. Enabling it again does not bring the connections back.",
    );
    await expect(disable.getByRole("button", { name: "Cancel" })).toBeFocused();
    const disabled = answered(page, "PATCH", clientEndpoint);
    await disable.getByRole("button", { name: "Disable client" }).click();
    expect((await disabled).status()).toBe(200);
    await expect(
      page.getByRole("button", { name: "Enable client" }),
    ).toBeVisible();
    await expect(page.getByText("0 grants, 0 people")).toBeVisible();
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

test("a member sees Not found in the API settings and client detail", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await signIn(page, reader.credentials);
  for (const path of [
    "/settings/api",
    "/settings/api/oauth-clients/00000000000000000000000000000000",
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
  await page.goto("/settings/api");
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
