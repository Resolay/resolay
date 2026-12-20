import { listOAuthGrantsRoute } from "@resolay/schema";
import { serverUrl } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { callMcp, connectedClient, refreshWith } from "./mcp-client.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

test.use({ locale: "en-US", timezoneId: "UTC" });

const time = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

test("a person sees the MCP client they connected under Authorized applications at desktop width and at 390 pixels, revokes its access, and its tokens stop working", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const mcpUrl = new URL("/mcp", serverUrl).href;
  await signIn(page, reader.credentials);
  const { clientId, tokens } = await connectedClient(page);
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
  const authorized = time.format(new Date(grant.createdAt));
  for (const shown of [
    "Test client",
    "registered",
    "/mcp",
    "Full access",
    `Authorized ${authorized}`,
    `Last used ${time.format(new Date(grant.lastUsedAt))}`,
  ]) {
    await expect(row.getByText(shown, { exact: true })).toBeVisible();
  }
  const revoke = row.getByRole("button", {
    name: `Revoke access for Test client on /mcp, authorized ${authorized}`,
    exact: true,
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
  await expect(dialog).toHaveAccessibleDescription(
    `Test client loses its connection to /mcp at once, and its tokens stop working. You authorized this connection on ${authorized}.`,
  );
  await dialog.getByRole("button", { name: "Revoke access" }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toHaveCount(0);
  await expect(
    section.getByText("No authorized applications.", { exact: true }),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);

  expect((await callMcp(mcpUrl, bearer)).status).toBe(401);
  const refreshed = await refreshWith(clientId, tokens.refresh_token ?? "");
  expect(refreshed.status).toBe(400);
  expect(await refreshed.json()).toMatchObject({ error: "invalid_grant" });
});
