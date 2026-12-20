import { randomBytes } from "node:crypto";
import {
  createIdentityProviderRoute,
  ssoDenyDetail,
  updateIdentityProviderRoute,
  updateUserRoute,
} from "@resolay/schema";
import {
  type FakeOidcProvider,
  type FakeUser,
  startFakeOidcProvider,
} from "../../server/test/fake-oidc-provider.ts";
import { signedInApi } from "./api.ts";
import { admin } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, fromItsOwnAddress, type Page, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use(unrecorded);

let idp: FakeOidcProvider;
test.beforeAll(async () => {
  idp = await startFakeOidcProvider("resolay");
});
test.afterAll(() => idp.close());

function suffix() {
  return randomBytes(4).toString("hex");
}

async function withProvider(
  run: (provider: { displayName: string }) => Promise<void>,
) {
  const api = await signedInApi(admin);
  const name = suffix();
  const displayName = `Linkable SSO ${name}`;
  const { id } = await api.request(createIdentityProviderRoute, {
    body: {
      preset: "generic-oidc",
      slug: `linkable-${name}`,
      displayName,
      fields: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      jit: { enabled: true, allowedDomains: [] },
    },
  });
  try {
    await run({ displayName });
  } finally {
    await api.request(updateIdentityProviderRoute, {
      params: { id },
      body: { enabled: false },
    });
  }
}

function newcomer(): FakeUser {
  const name = suffix();
  return {
    sub: `idp-${name}`,
    email: `sso-${name}@example.test`,
    email_verified: true,
    preferred_username: `sso-${name}`,
  };
}

async function continueWith(page: Page, displayName: string) {
  await page.goto("/sign-in");
  await page
    .getByRole("link", { name: `Continue with ${displayName}` })
    .click();
}

async function openSignInMethods(page: Page) {
  await page.goto("/settings/account/security");
  return page.getByRole("region", { name: "Sign-in methods" });
}

test("a person links a provider by signing in there once, returns to Security & access with it listed, and unlinks it while their password still signs them in", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await withProvider(async ({ displayName }) => {
    await signIn(page, reader.credentials);
    const methods = await openSignInMethods(page);
    await expect(methods.getByText("Password", { exact: true })).toBeVisible();

    idp.signInAs({ ...newcomer(), email: reader.credentials.email });
    await methods
      .getByRole("button", { name: `Link ${displayName}`, exact: true })
      .click();
    await expect(page).toHaveURL(/\/settings\/account\/security\?/);
    await expect(methods.getByRole("status")).toHaveText(
      `Linked ${displayName}.`,
    );
    const linked = methods
      .getByRole("listitem")
      .filter({ hasText: displayName });
    await expect(linked).toContainText(reader.credentials.email);
    await expect(
      methods.getByRole("button", { name: `Link ${displayName}`, exact: true }),
    ).toHaveCount(0);

    await linked
      .getByRole("button", { name: `Unlink ${displayName}`, exact: true })
      .click();
    await page
      .getByRole("dialog", { name: `Unlink ${displayName}` })
      .getByRole("button", { name: "Unlink" })
      .click();
    await expect(
      methods.getByRole("button", { name: `Link ${displayName}`, exact: true }),
    ).toBeVisible();
  });
});

test("a person whose only way in is one provider sees why its Unlink is disabled, and has no password listed", async ({
  page,
}) => {
  await withProvider(async ({ displayName }) => {
    idp.signInAs(newcomer());
    await continueWith(page, displayName);
    await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
    const methods = await openSignInMethods(page);
    const unlink = methods.getByRole("button", {
      name: `Unlink ${displayName}`,
      exact: true,
    });
    await expect(unlink).toBeDisabled();
    await expect(unlink).toHaveAccessibleDescription(
      "This is your only way to sign in, so you cannot unlink it.",
    );
    await expect(methods.getByText("Password", { exact: true })).toHaveCount(0);
  });
});

test("a person without a password sees no two-factor authentication section, since it adds a code to password sign-in", async ({
  page,
}) => {
  await withProvider(async ({ displayName }) => {
    idp.signInAs(newcomer());
    await continueWith(page, displayName);
    await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
    await openSignInMethods(page);
    await expect(
      page.getByRole("heading", { name: "Personal API keys" }),
    ).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Two-factor authentication" }),
    ).toHaveCount(0);
  });
});

test("linking an identity that already belongs to another account returns to Security & access with the reason", async ({
  page,
  browser,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await withProvider(async ({ displayName }) => {
    const owner = await browser.newContext();
    await fromItsOwnAddress(owner);
    try {
      const ownerPage = await owner.newPage();
      idp.signInAs(newcomer());
      await continueWith(ownerPage, displayName);
      await expect(
        ownerPage.getByRole("heading", { name: "My tasks" }),
      ).toBeVisible();
    } finally {
      await owner.close();
    }

    await signIn(page, reader.credentials);
    const methods = await openSignInMethods(page);
    await methods
      .getByRole("button", { name: `Link ${displayName}`, exact: true })
      .click();
    await expect(methods.getByRole("alert")).toHaveText(
      ssoDenyDetail["identity-in-use"],
    );
    await expect(
      methods.getByRole("button", { name: `Link ${displayName}`, exact: true }),
    ).toBeVisible();
  });
});

test("an admin refused at sign-in because their account must be linked from settings is led to Security & access", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await api.request(updateUserRoute, {
    params: { id: reader.user.id },
    body: { role: "admin" },
  });
  await withProvider(async ({ displayName }) => {
    idp.signInAs({ ...newcomer(), email: reader.credentials.email });
    await continueWith(page, displayName);
    const refusal = page.getByRole("alert");
    await expect(refusal).toContainText(ssoDenyDetail["link-from-settings"]);
    await refusal
      .getByRole("link", { name: "Go to Security & access" })
      .click();
    await page.getByLabel("Email").fill(reader.credentials.email);
    await page.getByLabel("Password").fill(reader.credentials.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(
      page.getByRole("heading", { name: "Security & access", level: 1 }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("region", { name: "Sign-in methods" })
        .getByRole("button", { name: `Link ${displayName}`, exact: true }),
    ).toBeVisible();
  });
});
