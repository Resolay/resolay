import { workspaceName } from "./instance.ts";
import { expect, type Page } from "./test.ts";

export async function openWorkspaceMenu(page: Page) {
  await page.getByRole("button", { name: workspaceName, exact: true }).click();
  return page.getByRole("menu");
}

export async function openSettings(page: Page) {
  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Settings" }).click();
  await expect(page).toHaveURL("/settings/account/notifications");
  return page.getByRole("navigation", { name: "Settings" });
}
