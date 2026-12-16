import { expect, test } from "@playwright/test";
import { problemCatalog, problemMediaType, problemType } from "@resolay/schema";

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
