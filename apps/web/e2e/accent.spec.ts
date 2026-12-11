import { expect, test } from "@playwright/test";
import { admin } from "./instance.ts";
import { workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

const themes = [
  { colorScheme: "light", fill: "rgb(8, 45, 90)", star: "rgb(237, 179, 51)" },
  {
    colorScheme: "dark",
    fill: "rgb(202, 228, 255)",
    star: "rgb(242, 205, 100)",
  },
] as const;

for (const { colorScheme, fill, star } of themes) {
  test(`in the ${colorScheme} theme the workspace menu names Resolay beside a gold star hidden from assistive technology, and the primary button takes the accent fill`, async ({
    page,
  }) => {
    const { project } = await workspace();
    await page.emulateMedia({ colorScheme });
    await signIn(page, admin);
    await page.goto(`/projects/${project.key}`);

    await expect(
      page.getByRole("button", { name: "New task", exact: true }),
    ).toHaveCSS("background-color", fill);

    const menu = await openWorkspaceMenu(page);
    const wordmark = menu.getByText("Resolay", { exact: true });
    await expect(wordmark).toBeVisible();
    const mark = wordmark.locator("svg");
    await expect(mark).toBeVisible();
    await expect(mark).toHaveAttribute("aria-hidden", "true");
    await expect(mark).toHaveCSS("color", star);
  });
}
