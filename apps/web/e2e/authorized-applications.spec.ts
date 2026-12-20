import {
  listOAuthGrantsRoute,
  OAuthRegisteredClient,
  OAuthTokenResponse,
} from "@resolay/schema";
import { serverUrl } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import {
  callMcp,
  fromOneAddress,
  json,
  loopbackCallback,
  pkce,
} from "./mcp-client.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

test.use({ locale: "en-US", timezoneId: "UTC" });

const time = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

const form = { "content-type": "application/x-www-form-urlencoded" };

test("a person sees the MCP client they connected under Authorized applications at desktop width and at 390 pixels, revokes its access, and its tokens stop working", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const mcpUrl = new URL("/mcp", serverUrl).href;
  const callback = await loopbackCallback();
  try {
    const client = OAuthRegisteredClient.parse(
      await json(new URL("/oauth/register", serverUrl).href, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Test client",
          redirect_uris: [callback.redirectUri],
        }),
      }),
    );
    const { verifier, challenge } = pkce();
    await signIn(page, reader.credentials);
    await page.goto(
      `/oauth/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: callback.redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
      })}`,
    );
    await page.getByRole("button", { name: "Approve" }).click();
    const code = (await callback.answer).get("code");
    if (code === null) throw new Error("The approval carries a code");
    const tokens = OAuthTokenResponse.parse(
      await json(new URL("/oauth/token", serverUrl).href, {
        headers: form,
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: callback.redirectUri,
          client_id: client.client_id,
          code_verifier: verifier,
        }),
      }),
    );
    const bearer = `Bearer ${tokens.access_token}`;
    expect((await callMcp(mcpUrl, bearer)).status).toBe(200);
    const {
      data: [grant],
    } = await reader.api.request(listOAuthGrantsRoute);
    if (grant === undefined || grant.lastUsedAt === null) {
      throw new Error("The grant is listed and its token was just used");
    }

    await page.goto("/settings/account/security");
    const section = page.getByRole("region", {
      name: "Authorized applications",
    });
    const row = section.getByRole("listitem");
    await expect(row).toHaveCount(1);
    for (const shown of [
      "Test client",
      "registered",
      "/mcp",
      "Full access",
      `Authorized ${time.format(new Date(grant.createdAt))}`,
      `Last used ${time.format(new Date(grant.lastUsedAt))}`,
    ]) {
      await expect(row.getByText(shown, { exact: true })).toBeVisible();
    }
    const revoke = row.getByRole("button", {
      name: "Revoke access for Test client",
    });
    await expect(revoke).toHaveText("Revoke access");
    await expectNoHorizontalScroll(page);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(row.getByText("Test client", { exact: true })).toBeVisible();
    await revoke.scrollIntoViewIfNeeded();
    const box = await revoke.boundingBox();
    expect(box !== null && box.x >= 0 && box.x + box.width <= 390).toBe(true);
    await expectNoHorizontalScroll(page);

    await revoke.click();
    const dialog = page.getByRole("dialog", { name: "Revoke access" });
    await expect(dialog).toContainText(
      "Test client loses this connection at once, and its tokens stop working.",
    );
    await dialog.getByRole("button", { name: "Revoke access" }).click();
    await expect(dialog).toBeHidden();
    await expect(row).toHaveCount(0);
    await expect(
      section.getByText("No authorized applications.", { exact: true }),
    ).toBeVisible();
    await expectNoHorizontalScroll(page);

    expect((await callMcp(mcpUrl, bearer)).status).toBe(401);
    const refreshed = await fetch(new URL("/oauth/token", serverUrl), {
      method: "POST",
      headers: { ...fromOneAddress, ...form },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token ?? "",
        client_id: client.client_id,
      }),
    });
    expect(refreshed.status).toBe(400);
    expect(await refreshed.json()).toMatchObject({ error: "invalid_grant" });
  } finally {
    callback.listener.close();
  }
});
