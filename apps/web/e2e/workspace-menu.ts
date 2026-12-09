import type { Page } from "@playwright/test";
import { workspaceName } from "./instance.ts";

export async function openWorkspaceMenu(page: Page) {
  await page.getByRole("button", { name: workspaceName, exact: true }).click();
  return page.getByRole("menu");
}
