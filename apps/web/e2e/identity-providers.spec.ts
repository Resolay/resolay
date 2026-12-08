import { randomBytes } from "node:crypto";
import { expect, type Page, type Request, test } from "@playwright/test";
import { createIdentityProviderRoute } from "@resolay/schema";
import { signedInApi } from "./api.ts";
import { admin, serverUrl } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

async function openUserMenu(page: Page, displayName: string) {
  await page.getByRole("button", { name: displayName, exact: true }).click();
}

async function openSecurity(page: Page) {
  await openUserMenu(page, admin.displayName);
  await page.getByRole("menuitem", { name: "Security", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Security", exact: true, level: 1 }),
  ).toBeVisible();
}

async function signOut(page: Page) {
  await openUserMenu(page, admin.displayName);
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
}

function isProviderPatch(request: Request) {
  return (
    request.method() === "PATCH" &&
    /^\/api\/v1\/admin\/identity-providers\/[^/]+$/.test(
      new URL(request.url()).pathname,
    )
  );
}

function recordResponseBodies(page: Page) {
  const bodies: Promise<string>[] = [];
  page.on("response", (response) => {
    bodies.push(response.text().catch(() => ""));
  });
  return () => Promise.all(bodies);
}

async function expectShownNowhere(page: Page, secret: string) {
  expect(await page.content()).not.toContain(secret);
  const fields = await page.locator("input, textarea").all();
  expect(
    await Promise.all(fields.map((field) => field.inputValue())),
  ).not.toContain(secret);
}

test("an admin adds an identity provider with its redirect URI known before saving, never sees the client secret again, and its sign-in button follows Enabled", async ({
  page,
}) => {
  const suffix = randomBytes(4).toString("hex");
  const slug = `idp-${suffix}`;
  const displayName = `Company SSO ${suffix}`;
  const clientSecret = `secret-${randomBytes(16).toString("hex")}`;
  const replacedSecret = `secret-${randomBytes(16).toString("hex")}`;
  const redirectUri = `${serverUrl.origin}/api/v1/auth/sso/${slug}/callback`;

  await signIn(page, admin);
  await openSecurity(page);
  await page.getByRole("button", { name: "Add identity provider" }).click();
  const form = page.getByRole("form", { name: "New identity provider" });
  await form
    .getByLabel("Provider", { exact: true })
    .selectOption({ label: "Authentik" });
  await form.getByLabel("Slug", { exact: true }).fill(slug);
  await form.getByLabel("Display name", { exact: true }).fill(displayName);
  await expect(form.getByLabel("Redirect URI", { exact: true })).toHaveValue(
    redirectUri,
  );
  await form.getByRole("button", { name: "Copy redirect URI" }).click();
  expect(await page.evaluate<string>("navigator.clipboard.readText()")).toBe(
    redirectUri,
  );
  await form
    .getByLabel("Authentik URL", { exact: true })
    .fill("https://idp.example.test");
  await form.getByLabel("Application slug", { exact: true }).fill("resolay");
  await form.getByLabel("Client ID", { exact: true }).fill(`client-${suffix}`);
  await form.getByLabel("Client secret", { exact: true }).fill(clientSecret);

  const responseBodies = recordResponseBodies(page);
  await form.getByRole("button", { name: "Add identity provider" }).click();
  const provider = page.getByRole("region", { name: displayName });
  await expect(
    provider.getByLabel("Redirect URI", { exact: true }),
  ).toHaveValue(redirectUri);
  await expect(provider).toContainText(slug);
  await expect(provider).toContainText("Authentik");
  await expect(provider).toContainText("Enabled");
  await expect(form).toHaveCount(0);
  await expectShownNowhere(page, clientSecret);

  await page.reload();
  await expect(
    provider.getByLabel("Redirect URI", { exact: true }),
  ).toHaveValue(redirectUri);
  await expectShownNowhere(page, clientSecret);

  const edit = provider.getByRole("form", { name: "Edit configuration" });
  await provider.getByRole("button", { name: "Edit configuration" }).click();
  await expect(edit.getByLabel("Issuer URL", { exact: true })).toHaveValue(
    "https://idp.example.test/application/o/resolay/",
  );
  await expect(edit.getByLabel("Client ID", { exact: true })).toHaveValue(
    `client-${suffix}`,
  );
  await expect(edit.getByLabel("New client secret")).toHaveCount(0);
  const keptSecret = page.waitForRequest(isProviderPatch);
  await edit.getByRole("button", { name: "Save" }).click();
  expect((await keptSecret).postDataJSON()).not.toHaveProperty([
    "config",
    "clientSecret",
  ]);
  await expect(edit).toHaveCount(0);

  await provider.getByRole("button", { name: "Edit configuration" }).click();
  await edit.getByRole("button", { name: "Replace secret" }).click();
  await edit
    .getByLabel("New client secret", { exact: true })
    .fill(replacedSecret);
  const newSecret = page.waitForRequest(isProviderPatch);
  await edit.getByRole("button", { name: "Save" }).click();
  expect((await newSecret).postDataJSON()).toMatchObject({
    config: { clientSecret: replacedSecret },
  });
  await expect(edit).toHaveCount(0);
  await expectShownNowhere(page, replacedSecret);

  const received = await responseBodies();
  expect(received.some((body) => body.includes(redirectUri))).toBe(true);
  for (const body of received) {
    expect(body).not.toContain(clientSecret);
    expect(body).not.toContain(replacedSecret);
  }

  const continueWith = page.getByRole("link", {
    name: `Continue with ${displayName}`,
  });
  await signOut(page);
  await expect(continueWith).toBeVisible();

  await signIn(page, admin);
  await openSecurity(page);
  await provider.getByRole("button", { name: "Edit configuration" }).click();
  await edit.getByLabel("Enabled", { exact: true }).uncheck();
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(edit).toHaveCount(0);
  await expect(provider).toContainText("Disabled");
  await signOut(page);
  await expect(continueWith).toHaveCount(0);
});

test("deleting an identity provider asks first, then removes it from the list", async ({
  page,
}) => {
  const suffix = randomBytes(4).toString("hex");
  const displayName = `Retired SSO ${suffix}`;
  const api = await signedInApi(admin);
  await api.request(createIdentityProviderRoute, {
    body: {
      preset: "generic-oidc",
      slug: `retired-${suffix}`,
      displayName,
      fields: {
        issuer: "https://retired.example.test",
        clientId: "retired",
        clientSecret: "retired-secret",
      },
    },
  });

  await signIn(page, admin);
  await openSecurity(page);
  const provider = page.getByRole("region", { name: displayName });
  await expect(provider).toContainText("OpenID Connect");
  await provider.getByRole("button", { name: "Delete" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete identity provider" });
  await expect(dialog).toContainText(
    `${displayName} is removed, and every identity linked to it.`,
  );
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect(dialog).toBeHidden();
  await expect(provider).toHaveCount(0);
});

test("a person who is not a workspace admin sees no Security item, and the page is not found", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await signIn(page, reader.credentials);

  await openUserMenu(page, reader.user.displayName);
  await expect(
    page.getByRole("menuitem", { name: "Notifications" }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "Security", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("menuitem", { name: "Security & access" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  await page.goto("/settings/security");
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
});
