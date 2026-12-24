import { loginRoute } from "@resolay/schema";
import { expect, fromItsOwnAddress, type Page } from "./test.ts";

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
