import { randomBytes } from "node:crypto";
import {
  createInviteRoute,
  deleteIdentityProviderRoute,
  InvitePreview,
  listIdentityProvidersRoute,
  updateAuthPolicyRoute,
} from "@resolay/schema";
import { answered, signedInApi } from "./api.ts";
import { breakGlassLink } from "./break-glass.ts";
import { withEnabledProvider } from "./enabled-provider.ts";
import { admin } from "./instance.ts";
import { signIn } from "./sign-in.ts";
import { holdingSignInPolicy } from "./sign-in-policy-lock.ts";
import { expect, fromItsOwnAddress, type Page, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";
import { openSettings } from "./workspace-menu.ts";

test.use(unrecorded);

async function openSecurity(page: Page) {
  await signIn(page, admin);
  const nav = await openSettings(page);
  await nav.getByRole("link", { name: "Security", exact: true }).click();
  const section = page.getByRole("region", {
    name: "Login methods",
    exact: true,
  });
  return {
    section,
    passwordSignIn: section.getByRole("switch", { name: "Password sign-in" }),
  };
}

test("an admin turns password sign-in off, the choice survives a reload, invites for members and admins alike ask for single sign-on, and the sign-in page has no password form", async ({
  page,
  browser,
}) => {
  await holdingSignInPolicy(() =>
    withEnabledProvider(async ({ api, displayName }) => {
      const { passwordSignIn } = await openSecurity(page);
      await expect(passwordSignIn).toBeChecked();
      await expect(passwordSignIn).toBeEnabled();

      const saved = answered(page, "PATCH", /^\/api\/v1\/admin\/auth-policy$/);
      await passwordSignIn.uncheck();
      const response = await saved;
      expect([response.status(), await response.json()]).toEqual([
        200,
        { passwordSignIn: false },
      ]);
      await page.reload();
      await expect(passwordSignIn).not.toBeChecked();

      const suffix = randomBytes(4).toString("hex");
      const visitor = await browser.newPage();
      await fromItsOwnAddress(visitor.context());
      try {
        for (const role of ["member", "admin"] as const) {
          const invite = await api.request(createInviteRoute, {
            body: { email: `${role}-${suffix}@example.test`, role },
          });
          const previewed = answered(
            visitor,
            "GET",
            /^\/api\/v1\/invite-tokens\/[^/]+$/,
          );
          await visitor.goto(invite.url);
          const preview = InvitePreview.parse(await (await previewed).json());
          expect(preview).toMatchObject({ role, passwordSignIn: false });
          await expect(
            visitor.getByText(
              "Sign in with single sign-on to accept this invite.",
            ),
          ).toBeVisible();
          await expect(visitor.getByLabel("Password")).toHaveCount(0);
        }

        await visitor.goto("/sign-in");
        await expect(
          visitor.getByRole("link", { name: `Continue with ${displayName}` }),
        ).toBeVisible();
        await expect(visitor.getByLabel("Password")).toHaveCount(0);
        await expect(
          visitor.getByRole("button", { name: "Sign in" }),
        ).toHaveCount(0);
      } finally {
        await visitor.close();
      }
    }),
  );
});

test("while no identity provider is enabled the switch stays on, cannot be turned off, and says why", async ({
  page,
}) => {
  await holdingSignInPolicy(async () => {
    const api = await signedInApi(admin);
    const providers = await api.requestAll(listIdentityProvidersRoute);
    expect(providers.filter(({ enabled }) => enabled)).toEqual([]);

    const { section, passwordSignIn } = await openSecurity(page);
    await expect(passwordSignIn).toBeChecked();
    await expect(passwordSignIn).toBeDisabled();
    await expect(passwordSignIn).toHaveAccessibleDescription(
      "Enable an identity provider before turning password sign-in off.",
    );
    await expect(section).not.toContainText(/break-glass|admins only/i);
  });
});

test("while password sign-in is off, disabling or deleting the last enabled identity provider is refused and the screen shows why", async ({
  page,
}) => {
  await holdingSignInPolicy(() =>
    withEnabledProvider(async ({ displayName }) => {
      const { passwordSignIn } = await openSecurity(page);
      await passwordSignIn.uncheck();
      await expect(passwordSignIn).not.toBeChecked();
      await expect(passwordSignIn).toBeEnabled();
      const provider = page.getByRole("region", { name: displayName });
      await expect(
        provider.getByText("OpenID Connect · Enabled"),
      ).toBeVisible();

      const edit = provider.getByRole("form", { name: "Edit configuration" });
      await provider
        .getByRole("button", { name: "Edit configuration" })
        .click();
      await edit.getByLabel("Enabled", { exact: true }).uncheck();
      await edit.getByRole("button", { name: "Save" }).click();
      await expect(edit.getByRole("alert")).toHaveText(
        "Disabling this provider would leave members no way to sign in, because it is the only enabled identity provider and password sign-in is off.",
      );
      await edit.getByRole("button", { name: "Cancel" }).click();

      await provider.getByRole("button", { name: "Delete" }).click();
      const dialog = page.getByRole("dialog", {
        name: "Delete identity provider",
      });
      await dialog.getByRole("button", { name: "Delete" }).click();
      await expect(dialog.getByRole("alert")).toHaveText(
        "Deleting this provider would leave members no way to sign in, because it is the only enabled identity provider and password sign-in is off.",
      );
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toBeHidden();
      await page.reload();
      await expect(
        provider.getByText("OpenID Connect · Enabled"),
      ).toBeVisible();
    }),
  );
});

test("adding an identity provider with password sign-in unchecked adds it and turns password sign-in off together", async ({
  page,
}) => {
  await holdingSignInPolicy(async () => {
    const api = await signedInApi(admin);
    const slug = `added-${randomBytes(4).toString("hex")}`;
    try {
      const { passwordSignIn } = await openSecurity(page);
      await expect(passwordSignIn).toBeDisabled();
      await page.getByRole("button", { name: "Add identity provider" }).click();
      const form = page.getByRole("form", { name: "New identity provider" });
      await form
        .getByLabel("Provider", { exact: true })
        .selectOption({ label: "OpenID Connect" });
      await form.getByLabel("Slug", { exact: true }).fill(slug);
      await form.getByLabel("Display name", { exact: true }).fill(slug);
      await form
        .getByLabel("Issuer URL", { exact: true })
        .fill("https://203.0.113.24");
      await form.getByLabel("Client ID", { exact: true }).fill("added-client");
      await form
        .getByLabel("Client secret", { exact: true })
        .fill("added-client-secret");
      const choice = form.getByLabel("Password sign-in", { exact: true });
      await expect(choice).toBeChecked();
      await choice.uncheck();
      const created = answered(
        page,
        "POST",
        /^\/api\/v1\/admin\/identity-providers$/,
      );
      await form.getByRole("button", { name: "Add identity provider" }).click();
      expect((await created).status()).toBe(201);
      await expect(page.getByRole("region", { name: slug })).toBeVisible();
      await expect(passwordSignIn).not.toBeChecked();
      await expect(passwordSignIn).toBeEnabled();
    } finally {
      await api.request(updateAuthPolicyRoute, {
        body: { passwordSignIn: true },
      });
      const providers = await api.requestAll(listIdentityProvidersRoute);
      for (const provider of providers.filter((p) => p.slug === slug)) {
        await api.request(deleteIdentityProviderRoute, {
          params: { id: provider.id },
        });
      }
    }
  });
});

test("a break-glass link opens a page naming the admin, signs in only when its button is pressed, even while password sign-in is off, and works once", async ({
  page,
  browser,
}) => {
  await holdingSignInPolicy(() =>
    withEnabledProvider(async ({ api }) => {
      await api.request(updateAuthPolicyRoute, {
        body: { passwordSignIn: false },
      });
      const link = await breakGlassLink(admin.email);
      expect(new URL(link).pathname).toBe("/sign-in/link");

      const signInAs = page.getByRole("button", {
        name: `Sign in as ${admin.email}`,
      });
      await page.goto(link);
      await expect(
        page.getByRole("heading", { name: "Sign in with a link" }),
      ).toBeVisible();
      await expect(signInAs).toBeVisible();
      await page.reload();
      await expect(signInAs).toBeVisible();

      const used = answered(page, "POST", /^\/api\/v1\/sign-in-links\/[^/]+$/);
      await signInAs.click();
      expect((await used).status()).toBe(200);
      await expect(
        page.getByRole("heading", { name: "My tasks" }),
      ).toBeVisible();

      const again = await browser.newPage();
      await fromItsOwnAddress(again.context());
      try {
        await again.goto(link);
        await expect(
          again.getByRole("heading", {
            name: "This sign-in link does not work",
          }),
        ).toBeVisible();
        await expect(
          again.getByText(
            "It is unknown, already used, or expired. Ask the server operator for a new one.",
          ),
        ).toBeVisible();
      } finally {
        await again.close();
      }
    }),
  );
});
