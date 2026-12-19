import { expect, test } from "@playwright/test";
import {
  problemCatalog,
  problemMediaType,
  problemType,
  ssoDenyDetail,
} from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";

test.use({ serviceWorkers: "block" });

test("a sign-in refused with 429 too-many-attempts shows the server's title", async ({
  page,
}) => {
  const tooManyAttempts = problemCatalog["too-many-attempts"];
  await page.route("**/api/v1/auth/login", (route) =>
    route.fulfill({
      status: tooManyAttempts.status,
      headers: { "content-type": problemMediaType, "retry-after": "600" },
      body: JSON.stringify({
        type: problemType("too-many-attempts"),
        ...tooManyAttempts,
      }),
    }),
  );
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill("someone@example.test");
  await page.getByLabel("Password").fill("any password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText(tooManyAttempts.title)).toBeVisible();
});

for (const reason of [
  "state-mismatch",
  "session-changed",
  "provider-disabled",
] as const) {
  test(`a single sign-on refused with ${reason} shows why on the sign-in page`, async ({
    page,
  }) => {
    await page.goto(`/sign-in?denied=${reason}`);
    await expect(page.getByRole("alert")).toHaveText(ssoDenyDetail[reason]);
  });
}

test("a signed-in person who opens the sign-in page with a refusal reason stays there and sees why", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await signIn(page, reader.credentials);
  await page.goto("/sign-in?denied=session-changed");
  await expect(page.getByRole("alert")).toHaveText(
    ssoDenyDetail["session-changed"],
  );
  await expect(page).toHaveURL(/\/sign-in\?denied=session-changed$/);
});

test("a signed-in person who opens the sign-in page without a valid refusal reason is sent on to the app", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await signIn(page, reader.credentials);
  for (const path of ["/sign-in", "/sign-in?denied=not-a-reason"]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
    await expect(page).not.toHaveURL(/\/sign-in/);
  }
});
