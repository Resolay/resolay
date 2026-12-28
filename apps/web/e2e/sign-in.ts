import { loginRoute } from "@resolay/schema";
import { type signedInApi, stopFollowingChanges } from "./api.ts";
import { forwardedFor, ownAddress, serverUrl } from "./instance.ts";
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

export async function installApiSession(
  page: Page,
  api: Awaited<ReturnType<typeof signedInApi>>,
) {
  const context = page.context();
  await fromItsOwnAddress(context);
  await context.addCookies([api.sessionCookie()]);
}

export async function openSignedIn(
  page: Page,
  api: Awaited<ReturnType<typeof signedInApi>>,
  path = "/my-tasks/assigned",
) {
  await installApiSession(page, api);
  await page.goto(path);
  if (path === "/my-tasks/assigned") {
    await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  }
}

export async function openWithoutChanges(
  page: Page,
  api: Parameters<typeof openSignedIn>[1],
  path?: string,
) {
  await stopFollowingChanges(page);
  await page.clock.setFixedTime(Date.now());
  await openSignedIn(page, api, path);
}

export async function signInWithoutChanges(
  page: Page,
  credentials: Parameters<typeof signIn>[1],
) {
  await stopFollowingChanges(page);
  await page.clock.setFixedTime(Date.now());
  await signIn(page, credentials);
}

export async function signInElsewhere(
  page: Page,
  credentials: { email: string; password: string },
) {
  const answer = await page.request.post(loginRoute.path, {
    data: credentials,
    headers: { origin: serverUrl.origin, [forwardedFor]: ownAddress() },
  });
  expect(answer.status()).toBe(200);
}

export async function clickAfterSessionEnds(target: Locator) {
  const page = target.page();
  const release = await page.evaluateHandle(() => {
    const original = window.fetch;
    const clicked = Promise.withResolvers<void>();
    window.fetch = async (...args) => {
      await clicked.promise;
      return original(...args);
    };
    return () => {
      window.fetch = original;
      clicked.resolve();
    };
  });
  try {
    await target.click();
    await page.context().clearCookies();
  } finally {
    await release.evaluate((resume) => resume());
    await release.dispose();
  }
}
