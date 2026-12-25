import { randomBytes } from "node:crypto";
import {
  CreatedInvite,
  createIdentityProviderRoute,
  createInviteRoute,
  deleteIdentityProviderRoute,
  getAuthPolicyRoute,
  InvitePreview,
  listIdentitiesRoute,
  listIdentityProvidersRoute,
  updateAuthPolicyRoute,
  updateIdentityProviderRoute,
  updateUserRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import {
  type FakeOidcProvider,
  startFakeOidcProvider,
} from "../../server/test/fake-oidc-provider.ts";
import { answered, signedInApi } from "./api.ts";
import { breakGlassLink } from "./break-glass.ts";
import { withEnabledProvider } from "./enabled-provider.ts";
import { admin } from "./instance.ts";
import { passphrases } from "./passphrases.ts";
import { joinByInvite } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { holdingSignInPolicy } from "./sign-in-policy-lock.ts";
import {
  type Browser,
  expect,
  fromItsOwnAddress,
  type Locator,
  type Page,
  type Route,
  test,
} from "./test.ts";
import { unrecorded } from "./unrecorded.ts";
import { openSettings } from "./workspace-menu.ts";

test.use(unrecorded);

let idp: FakeOidcProvider;
test.beforeAll(async () => {
  idp = await startFakeOidcProvider("resolay");
});
test.afterAll(() => idp.close());

async function openSecurity(page: Page) {
  const nav = await openSettings(page);
  await nav.getByRole("link", { name: "Security", exact: true }).click();
  const section = page.getByRole("region", {
    name: "Login methods",
    exact: true,
  });
  return {
    section,
    passwordSignIn: section.getByRole("switch", { name: "Password sign-in" }),
    confirmation: page.getByRole("dialog", {
      name: "Turn off password sign-in?",
    }),
  };
}

async function sentFrom(
  page: Page,
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  return page.evaluate(
    async ([method, path, body]) => {
      const answer = await fetch(path, {
        method,
        headers: { "content-type": "application/json" },
        body,
      });
      return { status: answer.status, body: await answer.json() };
    },
    [method, path, JSON.stringify(body)] as const,
  );
}

async function withLinkedOwner(
  browser: Browser,
  run: (setup: {
    owner: Page;
    displayName: string;
    api: Client;
    disableProvider: () => Promise<unknown>;
  }) => Promise<void>,
) {
  const suffix = randomBytes(4).toString("hex");
  const displayName = `Owner SSO ${suffix}`;
  const email = `owner-${suffix}@example.test`;
  const api = await signedInApi(admin);
  const { id } = await api.request(createIdentityProviderRoute, {
    body: {
      preset: "generic-oidc",
      slug: `owner-${suffix}`,
      displayName,
      fields: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
    },
  });
  const disableProvider = () =>
    api.request(updateIdentityProviderRoute, {
      params: { id },
      body: { enabled: false },
    });
  await api.request(createInviteRoute, { body: { email, role: "admin" } });
  const context = await browser.newContext();
  await fromItsOwnAddress(context);
  const owner = await context.newPage();
  try {
    idp.signInAs({
      sub: `owner-${suffix}`,
      email,
      email_verified: true,
      preferred_username: `owner-${suffix}`,
    });
    await owner.goto("/sign-in");
    await owner
      .getByRole("link", { name: `Continue with ${displayName}` })
      .click();
    await expect(
      owner.getByRole("heading", { name: "My tasks" }),
    ).toBeVisible();
    await api.request(updateUserRoute, {
      params: {
        id: await owner.evaluate<string>(
          async () => (await (await fetch("/api/v1/me")).json()).id,
        ),
      },
      body: { workspaceRole: "owner" },
    });
    await owner.reload();
    await run({ owner, displayName, api, disableProvider });
  } finally {
    const restored = await sentFrom(
      owner,
      "PATCH",
      updateAuthPolicyRoute.path,
      {
        passwordSignIn: true,
      },
    );
    await context.close();
    expect(restored.status).toBe(200);
    await (await signedInApi(admin)).request(updateIdentityProviderRoute, {
      params: { id },
      body: { enabled: false },
    });
  }
}

async function turnOffIn(page: Page) {
  const { passwordSignIn, confirmation } = await openSecurity(page);
  await passwordSignIn.click();
  const saved = answered(page, "PATCH", /^\/api\/v1\/admin\/auth-policy$/);
  await confirmation
    .getByRole("button", { name: "Turn off and end sessions" })
    .click();
  const response = await saved;
  await expect(passwordSignIn).not.toBeChecked();
  await expect(passwordSignIn).toBeFocused();
  return { passwordSignIn, confirmation, response };
}

const policyPath = `**${getAuthPolicyRoute.path}`;
function onPolicyRead(page: Page, answer: (route: Route) => Promise<void>) {
  return page.route(policyPath, (route) =>
    route.request().method() === "GET" ? answer(route) : route.fallback(),
  );
}

const identitiesPath = `**${listIdentitiesRoute.path}?*`;

const refused = {
  status: 400,
  contentType: "application/problem+json",
  json: { type: "about:blank", title: "Not readable now", status: 400 },
};

test("the break-glass admin turns password sign-in off after a dialog names the sessions that end, a single sign-on session stays, and that page, another open tab, the sign-in page and invites then ask for single sign-on", async ({
  page,
  browser,
}) => {
  await holdingSignInPolicy(() =>
    withLinkedOwner(browser, async ({ owner, displayName }) => {
      await signIn(page, admin);
      const asAdmin = await openSecurity(page);
      await expect(asAdmin.passwordSignIn).toBeEnabled();
      await asAdmin.passwordSignIn.click();
      await expect(asAdmin.confirmation).toHaveAccessibleDescription(
        /^This signs out \d+ sessions of \d+ (person|people) at once, yours included: /,
      );
      await expect(asAdmin.confirmation).toContainText(
        "Afterwards, you come back only with a sign-in link from the server's shell, because your account never signs in through an identity provider.",
      );
      await asAdmin.confirmation
        .getByRole("button", { name: "Cancel" })
        .click();
      await expect(asAdmin.passwordSignIn).toBeChecked();
      await expect(asAdmin.passwordSignIn).toBeFocused();

      const asOwner = await openSecurity(owner);
      await asOwner.passwordSignIn.click();
      await expect(asOwner.confirmation).toHaveAccessibleDescription(
        /^This signs out \d+ sessions? of \d+ (person|people) at once: /,
      );
      await expect(asOwner.confirmation).toContainText("API keys");
      await expect(asOwner.confirmation).not.toContainText("Afterwards");
      await owner.keyboard.press("Escape");
      await expect(asOwner.passwordSignIn).toBeChecked();
      await expect(asOwner.passwordSignIn).toBeFocused();

      const otherTab = await page.context().newPage();
      await otherTab.goto("/");
      await openSecurity(otherTab);
      const saved = answered(page, "PATCH", /^\/api\/v1\/admin\/auth-policy$/);
      await asAdmin.passwordSignIn.click();
      await asAdmin.confirmation
        .getByRole("button", { name: "Turn off and end sessions" })
        .click();
      const response = await saved;
      expect(response.status()).toBe(200);
      const answer = await response.json();
      expect(answer).toMatchObject({
        passwordSignIn: false,
        passwordSessions: { sessions: 0, people: 0, includesYours: false },
      });
      expect(answer.sessionsEnded).toBeGreaterThan(0);
      const asksOnlyForSingleSignOn = async (asked: Locator) => {
        await expect(
          asked.getByRole("link", { name: `Continue with ${displayName}` }),
        ).toBeVisible();
        await expect(asked.getByLabel("Password")).toHaveCount(0);
        await expect(
          asked.getByRole("button", { name: "Sign in" }),
        ).toHaveCount(0);
      };
      await asksOnlyForSingleSignOn(
        page.getByRole("dialog", { name: "Sign in again" }),
      );
      await otherTab
        .getByRole("navigation", { name: "Settings" })
        .getByRole("link", { name: "Webhooks", exact: true })
        .click();
      await asksOnlyForSingleSignOn(
        otherTab.getByRole("dialog", { name: "Sign in again" }),
      );
      await page.reload();
      await asksOnlyForSingleSignOn(page.getByRole("main"));
      await owner.reload();
      await expect(asOwner.passwordSignIn).not.toBeChecked();

      const suffix = randomBytes(4).toString("hex");
      const visitor = await browser.newPage();
      await fromItsOwnAddress(visitor.context());
      try {
        for (const role of ["member", "admin"] as const) {
          const invited = await sentFrom(
            owner,
            "POST",
            createInviteRoute.path,
            {
              email: `${role}-${suffix}@example.test`,
              role,
            },
          );
          const previewed = answered(
            visitor,
            "POST",
            /^\/api\/v1\/invite-preview$/,
          );
          await visitor.goto(CreatedInvite.parse(invited.body).url);
          const preview = InvitePreview.parse(await (await previewed).json());
          expect(preview).toMatchObject({ role, passwordSignIn: false });
          await expect(
            visitor.getByText(
              "Sign in with single sign-on to accept this invite.",
            ),
          ).toBeVisible();
          await expect(visitor.getByLabel("Password")).toHaveCount(0);
        }
      } finally {
        await visitor.close();
      }
    }),
  );
});

test("the dialog reads the numbers again when it opens, cannot be confirmed before they are there, and offers to try again when they cannot be read", async ({
  browser,
}) => {
  await holdingSignInPolicy(() =>
    withLinkedOwner(browser, async ({ owner: page }) => {
      const { passwordSignIn, confirmation } = await openSecurity(page);
      await expect(passwordSignIn).toBeEnabled();
      const api = await signedInApi(admin);
      const { passwordSessions } = await api.request(getAuthPolicyRoute);
      const numbers = new RegExp(
        `^This signs out ${passwordSessions.sessions} sessions of ${passwordSessions.people} (person|people) at once: `,
      );
      const turnOff = confirmation.getByRole("button", { name: /^Turn off/ });

      const held = Promise.withResolvers<void>();
      await onPolicyRead(page, async (route) => {
        await held.promise;
        await route.continue();
      });
      await passwordSignIn.click();
      await expect(confirmation).toHaveAccessibleDescription(
        "Reading which sessions end…",
      );
      await expect(turnOff).toBeDisabled();
      held.resolve();
      await expect(confirmation).toHaveAccessibleDescription(numbers);
      await expect(confirmation.getByRole("status")).toHaveText(numbers);
      await expect(turnOff).toBeEnabled();
      await page.keyboard.press("Escape");
      await page.unroute(policyPath);

      await onPolicyRead(page, (route) => route.fulfill(refused));
      await passwordSignIn.click();
      await expect(confirmation.getByRole("alert")).toHaveText(
        "Not readable now",
      );
      await expect(confirmation).toHaveAccessibleDescription(
        "Which sessions end could not be read.",
      );
      await expect(turnOff).toHaveCount(0);
      await page.unroute(policyPath);
      await confirmation.getByRole("button", { name: "Try again" }).click();
      await expect(confirmation).toHaveAccessibleDescription(numbers);
      await expect(turnOff).toBeEnabled();
    }),
  );
});

test("the dialog says when no session ends and when only the caller's own does", async ({
  browser,
}) => {
  await holdingSignInPolicy(() =>
    withLinkedOwner(browser, async ({ owner: page, api }) => {
      const policy = await api.request(getAuthPolicyRoute);
      const { passwordSignIn, confirmation } = await openSecurity(page);
      for (const { sessions, description, button } of [
        {
          sessions: 0,
          description:
            "No session ends, because none was opened with a password.",
          button: "Turn off password sign-in",
        },
        {
          sessions: 1,
          description: /^This signs you out at once\. /,
          button: "Turn off and end sessions",
        },
      ]) {
        await onPolicyRead(page, (route) =>
          route.fulfill({
            json: {
              ...policy,
              passwordSessions: {
                sessions,
                people: sessions,
                includesYours: sessions === 1,
              },
            },
          }),
        );
        await passwordSignIn.click();
        await expect(confirmation).toHaveAccessibleDescription(description);
        await expect(
          confirmation.getByRole("button", { name: button, exact: true }),
        ).toBeEnabled();
        await page.keyboard.press("Escape");
        await page.unroute(policyPath);
      }
    }),
  );
});

test("a refusal says why and leaves the switch on, and the dialog then shows the reason and no button", async ({
  browser,
}) => {
  await holdingSignInPolicy(() =>
    withLinkedOwner(browser, async ({ owner: page, disableProvider }) => {
      const { section, passwordSignIn, confirmation } =
        await openSecurity(page);
      await passwordSignIn.click();
      const turnOff = confirmation.getByRole("button", { name: /^Turn off/ });
      await expect(turnOff).toBeEnabled();
      await disableProvider();
      const saved = answered(page, "PATCH", /^\/api\/v1\/admin\/auth-policy$/);
      await turnOff.click();
      expect((await saved).status()).toBe(409);
      await expect(section.getByRole("alert")).toHaveText(
        "No identity provider is enabled, so with password sign-in off members could not sign in. Enable one first.",
      );
      await expect(passwordSignIn).toBeChecked();
      await expect(passwordSignIn).toBeFocused();

      await passwordSignIn.click();
      await expect(confirmation).toHaveAccessibleDescription(
        "Enable an identity provider before turning password sign-in off.",
      );
      await expect(turnOff).toHaveCount(0);
      await confirmation.getByRole("button", { name: "Cancel" }).click();
      await expect(passwordSignIn).toBeDisabled();
      await expect(passwordSignIn).toBeFocused();
    }),
  );
});

test("an owner signed in with a password is told the way back that their linked identities allow, and a failed read of them keeps the page and names none", async ({
  page,
  browser,
}) => {
  await holdingSignInPolicy(() =>
    withLinkedOwner(browser, async ({ api, displayName }) => {
      const suffix = randomBytes(4).toString("hex");
      const credentials = {
        email: `second-${suffix}@example.test`,
        password: passphrases.colleague,
      };
      const { id } = await joinByInvite(api, {
        ...credentials,
        handle: `second-${suffix}`,
        displayName: `Second ${suffix}`,
        role: "admin",
      });
      await api.request(updateUserRoute, {
        params: { id },
        body: { workspaceRole: "owner" },
      });
      await signIn(page, credentials);
      const { passwordSignIn, confirmation } = await openSecurity(page);
      await page.getByRole("button", { name: "Add identity provider" }).click();
      const slug = page.getByLabel("Slug", { exact: true });
      await slug.fill("typed-before");

      await page.route(identitiesPath, (route) => route.fulfill(refused));
      await passwordSignIn.click();
      await expect(confirmation).toHaveAccessibleDescription(/yours included/);
      await expect(confirmation).not.toContainText("Afterwards");
      await page.keyboard.press("Escape");
      await expect(slug).toHaveValue("typed-before");
      await page.unroute(identitiesPath);

      await passwordSignIn.click();
      await expect(confirmation).toContainText(
        "Afterwards, you come back only with a sign-in link from the server's shell, because your account has no identity at an enabled identity provider. Link one first to sign in through it.",
      );
      await page.keyboard.press("Escape");

      idp.signInAs({
        sub: `second-${suffix}`,
        email: credentials.email,
        email_verified: true,
        preferred_username: `second-${suffix}`,
      });
      await page.goto("/settings/account/security");
      await page
        .getByRole("button", { name: `Link ${displayName}`, exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: `Unlink ${displayName}` }),
      ).toBeVisible();
      await page.goto("/settings/admin/security");
      await passwordSignIn.click();
      await expect(confirmation).toContainText(
        "Afterwards, sign in again through your identity provider.",
      );
    }),
  );
});

test("turning password sign-in on again asks nothing", async ({ browser }) => {
  await holdingSignInPolicy(() =>
    withLinkedOwner(browser, async ({ owner: page }) => {
      const { passwordSignIn, confirmation } = await turnOffIn(page);
      const saved = answered(page, "PATCH", /^\/api\/v1\/admin\/auth-policy$/);
      await passwordSignIn.click();
      await expect(confirmation).toHaveCount(0);
      expect((await saved).status()).toBe(200);
      await expect(passwordSignIn).toBeChecked();
      await expect(passwordSignIn).toBeFocused();
      const { passwordSignIn: on } = await (await signedInApi(admin)).request(
        getAuthPolicyRoute,
      );
      expect(on).toBe(true);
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

    await signIn(page, admin);
    const { section, passwordSignIn } = await openSecurity(page);
    await expect(passwordSignIn).toBeChecked();
    await expect(passwordSignIn).toBeDisabled();
    await expect(passwordSignIn).toHaveAccessibleDescription(
      "Enable an identity provider before turning password sign-in off.",
    );
    await expect(section).not.toContainText(/break-glass|admins only/i);
  });
});

test("while a provider is enabled but no workspace owner has an identity at it, the switch stays on and says to link one", async ({
  page,
}) => {
  await holdingSignInPolicy(() =>
    withEnabledProvider(async () => {
      await signIn(page, admin);
      const { passwordSignIn } = await openSecurity(page);
      await expect(passwordSignIn).toBeChecked();
      await expect(passwordSignIn).toBeDisabled();
      await expect(passwordSignIn).toHaveAccessibleDescription(
        "Link a workspace owner's account to an enabled identity provider before turning password sign-in off.",
      );
    }),
  );
});

test("disabling and enabling the provider of the only linked owner makes the switch unusable and usable again without a reload", async ({
  browser,
}) => {
  await holdingSignInPolicy(() =>
    withLinkedOwner(browser, async ({ owner: page, displayName }) => {
      const { passwordSignIn } = await openSecurity(page);
      await expect(passwordSignIn).toBeEnabled();
      const provider = page.getByRole("region", { name: displayName });
      const edit = provider.getByRole("form", { name: "Edit configuration" });
      for (const enabled of [false, true]) {
        await provider
          .getByRole("button", { name: "Edit configuration" })
          .click();
        await edit.getByLabel("Enabled", { exact: true }).setChecked(enabled);
        await edit.getByRole("button", { name: "Save" }).click();
        await expect(passwordSignIn).toBeEnabled({ enabled });
      }
    }),
  );
});

test("while password sign-in is off, disabling or deleting the last enabled identity provider is refused and the screen shows why", async ({
  browser,
}) => {
  await holdingSignInPolicy(() =>
    withLinkedOwner(browser, async ({ owner: page, displayName }) => {
      const { passwordSignIn } = await turnOffIn(page);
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

test("the form for a new identity provider offers no choice about password sign-in, and adding one leaves it on", async ({
  page,
}) => {
  await holdingSignInPolicy(async () => {
    const api = await signedInApi(admin);
    const slug = `added-${randomBytes(4).toString("hex")}`;
    try {
      await signIn(page, admin);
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
      await expect(form).not.toContainText("Password sign-in");
      const created = answered(
        page,
        "POST",
        /^\/api\/v1\/admin\/identity-providers$/,
      );
      await form.getByRole("button", { name: "Add identity provider" }).click();
      const response = await created;
      expect(response.status()).toBe(201);
      expect(response.request().postDataJSON()).not.toHaveProperty(
        "passwordSignIn",
      );
      await expect(page.getByRole("region", { name: slug })).toBeVisible();
      await expect(passwordSignIn).toBeChecked();
    } finally {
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
    withLinkedOwner(browser, async ({ owner }) => {
      const off = await sentFrom(owner, "PATCH", updateAuthPolicyRoute.path, {
        passwordSignIn: false,
      });
      expect(off.status).toBe(200);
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

      const used = answered(page, "POST", /^\/api\/v1\/auth\/sign-in-link$/);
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
