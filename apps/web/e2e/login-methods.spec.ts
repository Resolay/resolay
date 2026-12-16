import { randomBytes } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import {
  createInviteRoute,
  InvitePreview,
  listIdentityProvidersRoute,
  updateAuthPolicyRoute,
} from "@resolay/schema";
import { answered, signedInApi } from "./api.ts";
import { withEnabledProvider } from "./enabled-provider.ts";
import { admin } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { holdingSignInPolicy } from "./sign-in-policy-lock.ts";
import { openSettings } from "./workspace-menu.ts";

async function openLoginMethods(page: Page) {
  await signIn(page, admin, { at: "/sign-in/password" });
  const nav = await openSettings(page);
  await nav.getByRole("link", { name: "Security", exact: true }).click();
  const section = page.getByRole("region", {
    name: "Login methods",
    exact: true,
  });
  const choices = section.getByRole("group", { name: "Password sign-in" });
  return {
    section,
    everyone: choices.getByRole("radio", { name: /^Everyone/ }),
    adminsOnly: choices.getByRole("radio", { name: /^Admins only/ }),
  };
}

test("an admin limits password sign-in to admins, the choice survives a reload, a member invite's preview offers no password and its page asks for single sign-on, and during break-glass an admin invite's preview offers a password and its page shows the password form", async ({
  page,
  browser,
}) => {
  await holdingSignInPolicy(() =>
    withEnabledProvider(async ({ api }) => {
      const { everyone, adminsOnly } = await openLoginMethods(page);
      await expect(everyone).toBeChecked();

      const saved = answered(page, "PATCH", /^\/api\/v1\/admin\/auth-policy$/);
      await adminsOnly.check();
      const response = await saved;
      expect([response.status(), await response.json()]).toEqual([
        200,
        { localLogin: "admins", breakGlass: true },
      ]);
      await page.reload();
      await expect(adminsOnly).toBeChecked();

      const suffix = randomBytes(4).toString("hex");
      for (const role of ["member", "admin"] as const) {
        const invite = await api.request(createInviteRoute, {
          body: { email: `${role}-${suffix}@example.test`, role },
        });
        const visitor = await browser.newPage();
        try {
          const previewed = answered(
            visitor,
            "GET",
            /^\/api\/v1\/invite-tokens\/[^/]+$/,
          );
          await visitor.goto(invite.url);
          const preview = InvitePreview.parse(await (await previewed).json());
          expect(preview).toMatchObject({
            role,
            passwordSignIn: role === "admin",
          });
          await expect(
            visitor.getByRole("heading", { name: /^Join / }),
          ).toBeVisible();
          const createAccount = visitor.getByRole("button", {
            name: "Create account",
          });
          const password = visitor.getByLabel("Password");
          const askForSingleSignOn = visitor.getByText(
            "Sign in with single sign-on to accept this invite.",
          );
          if (role === "member") {
            await expect(askForSingleSignOn).toBeVisible();
            await expect(createAccount).toHaveCount(0);
            await expect(password).toHaveCount(0);
          } else {
            await expect(createAccount).toBeVisible();
            await expect(password).toBeVisible();
            await expect(askForSingleSignOn).toHaveCount(0);
          }
        } finally {
          await visitor.close();
        }
      }
    }),
  );
});

test("under Admins only with a provider enabled the sign-in page has no password field and names no policy, and on the password page a member's right password gets the same message as a wrong one", async ({
  page,
}) => {
  await holdingSignInPolicy(() =>
    withEnabledProvider(async ({ api, displayName }) => {
      const { project } = await workspace();
      const member = await newReader(api, project);
      await api.request(updateAuthPolicyRoute, {
        body: { localLogin: "admins" },
      });
      await page.goto("/sign-in");
      const body = page.locator("body");
      await expect(
        page.getByRole("link", { name: `Continue with ${displayName}` }),
      ).toBeVisible();
      await expect(page.getByLabel("Password")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Sign in" })).toHaveCount(
        0,
      );
      await expect(body).not.toContainText(/admin|break-glass|password/i);

      await page.goto("/sign-in/password");
      await expect(body).not.toContainText(/admin|break-glass/i);
      const alert = page.getByRole("alert");
      const attempt = async (password: string) => {
        await page.getByLabel("Email").fill(member.credentials.email);
        await page.getByLabel("Password").fill(password);
        const refused = answered(page, "POST", /^\/api\/v1\/auth\/login$/);
        await page.getByRole("button", { name: "Sign in" }).click();
        expect((await refused).status()).toBe(401);
      };
      await attempt("not the member password");
      await expect(alert).toBeVisible();
      const wrongPassword = await alert.textContent();
      await attempt(member.credentials.password);
      await expect(alert).toHaveText(wrongPassword ?? "");
      await expect(body).not.toContainText(/admin|break-glass/i);
    }),
  );
});

test("during break-glass an admin signs in on the password page and sees the notice on every page, and a member does not", async ({
  page,
  browser,
}) => {
  const notice =
    "Break-glass is on. Admins can sign in with a password. Set RESOLAY_BREAK_GLASS=off and restart the server when you are done.";
  await holdingSignInPolicy(() =>
    withEnabledProvider(async ({ api }) => {
      const { project } = await workspace();
      const member = await newReader(api, project);
      await api.request(updateAuthPolicyRoute, {
        body: { localLogin: "admins" },
      });
      const { section } = await openLoginMethods(page);
      await expect(page.getByText(notice)).toBeVisible();
      await expect(section).toContainText(
        "Break-glass is on, so admins can sign in with a password until RESOLAY_BREAK_GLASS is off again.",
      );
      await page.goto("/");
      await expect(
        page.getByRole("heading", { name: "My tasks" }),
      ).toBeVisible();
      await expect(page.getByText(notice)).toBeVisible();

      await api.request(updateAuthPolicyRoute, { body: { localLogin: "all" } });
      const memberPage = await browser.newPage();
      try {
        await signIn(memberPage, member.credentials);
        await expect(memberPage.getByText(notice)).toHaveCount(0);
      } finally {
        await memberPage.close();
      }
    }),
  );
});

test("Admins only is refused while no identity provider is enabled, the section shows why, and Everyone stays chosen", async ({
  page,
}) => {
  await holdingSignInPolicy(async () => {
    const api = await signedInApi(admin);
    const providers = await api.requestAll(listIdentityProvidersRoute);
    expect(providers.filter(({ enabled }) => enabled)).toEqual([]);

    const { section, everyone, adminsOnly } = await openLoginMethods(page);
    await expect(section).toContainText(
      "Members sign in through an identity provider, so this needs at least one enabled.",
    );
    await expect(everyone).toBeChecked();
    const refused = answered(page, "PATCH", /^\/api\/v1\/admin\/auth-policy$/);
    await adminsOnly.click();
    expect((await refused).status()).toBe(409);
    await expect(section.getByRole("alert")).toHaveText(
      "No identity provider is enabled, so members could not sign in. Enable one first.",
    );
    await expect(everyone).toBeChecked();
    await expect(adminsOnly).not.toBeChecked();
    await page.reload();
    await expect(everyone).toBeChecked();
  });
});

test("under Admins only, disabling or deleting the last enabled identity provider is refused and the screen shows why", async ({
  page,
}) => {
  await holdingSignInPolicy(() =>
    withEnabledProvider(async ({ api, displayName }) => {
      await api.request(updateAuthPolicyRoute, {
        body: { localLogin: "admins" },
      });
      await openLoginMethods(page);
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
        "Disabling this provider would leave members no way to sign in, because it is the only enabled identity provider and password sign-in is limited to admins.",
      );
      await edit.getByRole("button", { name: "Cancel" }).click();
      await expect(
        provider.getByText("OpenID Connect · Enabled"),
      ).toBeVisible();

      await provider.getByRole("button", { name: "Delete" }).click();
      const dialog = page.getByRole("dialog", {
        name: "Delete identity provider",
      });
      await dialog.getByRole("button", { name: "Delete" }).click();
      await expect(dialog.getByRole("alert")).toHaveText(
        "Deleting this provider would leave members no way to sign in, because it is the only enabled identity provider and password sign-in is limited to admins.",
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

test.describe("a workspace already limited to admins with no enabled provider", () => {
  test.use({ serviceWorkers: "block" });

  test("shows a warning, and choosing Everyone clears it", async ({ page }) => {
    await holdingSignInPolicy(async () => {
      await page.route("**/api/v1/instance", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...(await response.json()), ssoProviders: [] },
        });
      });
      await page.route("**/api/v1/workspace", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...(await response.json()), localLogin: "admins" },
        });
      });
      const { section, everyone, adminsOnly } = await openLoginMethods(page);
      const warning = section.getByText(
        "No identity provider is enabled, so members cannot sign in. Enable one, or choose Everyone.",
      );
      await expect(adminsOnly).toBeChecked();
      await expect(warning).toBeVisible();
      const saved = answered(page, "PATCH", /^\/api\/v1\/admin\/auth-policy$/);
      await everyone.check();
      expect((await saved).status()).toBe(200);
      await expect(warning).toHaveCount(0);
    });
  });
});
