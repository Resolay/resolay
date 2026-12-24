import { expect, type Locator } from "./test.ts";

export function propertyChip(
  dialog: Locator,
  property: "Status" | "Priority" | "Assignee",
): Locator {
  return dialog.getByRole("button", { name: new RegExp(`^${property}: `) });
}

export async function openChip(chip: Locator): Promise<Locator> {
  await chip.click();
  const menu = chip.page().getByRole("menu");
  await expect(menu).toBeVisible();
  return menu;
}

export async function chooseFromChip(chip: Locator, choice: string) {
  const menu = await openChip(chip);
  await menu.getByRole("menuitem", { name: choice, exact: true }).click();
  await expect(menu).toHaveCount(0);
}
