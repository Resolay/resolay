import { Instance, instanceRoute } from "@resolay/schema";
import { authMarkThemes, expectAuthMark, lookOf } from "./auth-mark.ts";
import { expect, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

for (const theme of authMarkThemes) {
  test(`the sign-in page shows Resolay beside the decorative Keystone mark ${lookOf(theme)} in the ${theme.colorScheme} theme`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme.colorScheme });
    await page.goto("/sign-in");
    await expectAuthMark(page, theme);
  });
}

test("the sign-in page shows its host and gives a lone provider the primary style only when password sign-in is off", async ({
  page,
}) => {
  const instance = Instance.parse(
    await (await page.request.get(instanceRoute.path)).json(),
  );
  let passwordSignIn = false;
  await page.emulateMedia({ colorScheme: "light" });
  await page.route(`**${instanceRoute.path}`, (route) =>
    route.fulfill({
      json: {
        ...instance,
        passwordSignIn,
        ssoProviders: [
          { slug: "workspace", displayName: "Workspace SSO", protocol: "oidc" },
        ],
      },
    }),
  );
  await page.goto("/sign-in");
  const provider = page.getByRole("link", {
    name: "Continue with Workspace SSO",
  });
  const signIn = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(
    page.getByText(new URL(page.url()).host, { exact: true }),
  ).toBeVisible();
  await expect(provider).toHaveCSS(
    "background-color",
    authMarkThemes[0].tileFill,
  );
  await expect(signIn).toHaveCount(0);

  passwordSignIn = true;
  await page.reload();
  await expect(provider).toHaveCSS("background-color", "oklch(1 0 0)");
  await expect(signIn).toHaveCSS(
    "background-color",
    authMarkThemes[0].tileFill,
  );
});
