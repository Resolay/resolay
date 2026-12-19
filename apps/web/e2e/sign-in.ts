import { expect, type Page } from "@playwright/test";
import { fromItsOwnAddress } from "./instance.ts";

export async function signIn(
  page: Page,
  credentials: { email: string; password: string },
) {
  await page
    .context()
    .setExtraHTTPHeaders(Object.fromEntries([fromItsOwnAddress()]));
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(credentials.email);
  await page.getByLabel("Password").fill(credentials.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
}
