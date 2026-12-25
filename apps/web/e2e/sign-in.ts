import { loginRoute } from "@resolay/schema";
import { fromTheApp } from "./people.ts";
import { expect, fromItsOwnAddress, type Locator, type Page } from "./test.ts";

export const waitAfterFailedSignIns =
  /^Too many failed sign-ins\. Try again in \d+ minutes\. If you have signed in to this account in another browser, you can still sign in there\.$/;

export async function failTenSignInsElsewhere(email: string) {
  const elsewhere = fromTheApp();
  for (let failed = 0; failed < 10; failed++) {
    await expect(
      elsewhere.request(loginRoute, {
        body: { email, password: "not the password" },
      }),
    ).rejects.toMatchObject({ slug: "invalid-credentials" });
  }
}

export async function refuseTheCodeStep(
  form: Page | Locator,
  email: string,
  providerName: string,
) {
  const code = form.getByLabel("Authentication code");
  const provider = form.getByRole("link", {
    name: `Continue with ${providerName}`,
  });
  await expect(code).toBeVisible();
  await expect(provider).toHaveCount(0);
  await failTenSignInsElsewhere(email);
  await code.fill("123456");
  await form.getByRole("button", { name: "Sign in" }).click();
  await expect(form.getByRole("alert")).toHaveText(waitAfterFailedSignIns);
  await expect(provider).toBeVisible();
}

export async function signIn(
  page: Page,
  credentials: { email: string; password: string },
) {
  await fromItsOwnAddress(page.context());
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(credentials.email);
  await page.getByLabel("Password").fill(credentials.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
}

export async function signInElsewhere(
  page: Page,
  credentials: { email: string; password: string },
) {
  const status = await page.evaluate(
    `fetch(${JSON.stringify(loginRoute.path)}, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: ${JSON.stringify(JSON.stringify(credentials))},
    }).then((answer) => answer.status)`,
  );
  expect(status).toBe(200);
}
