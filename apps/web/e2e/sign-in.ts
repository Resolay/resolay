import { expect, type Page } from "@playwright/test";

export async function signIn(
  page: Page,
  credentials: { email: string; password: string },
  { at = "/sign-in" }: { at?: "/sign-in" | "/sign-in/password" } = {},
) {
  await page.goto(at);
  await page.getByLabel("Email").fill(credentials.email);
  await page.getByLabel("Password").fill(credentials.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
}
