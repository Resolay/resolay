import { randomBytes } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { createProjectRoute, createTaskRoute } from "@resolay/schema";
import { workspaceName } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

test.use({ serviceWorkers: "block" });

async function setup() {
  const { api } = await workspace();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `S${suffix}`, name: `Shortcuts ${suffix}` },
  });
  const reader = await newReader(api, project, `Nora ${suffix}`);
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Check the shortcuts" },
  });
  return { project, reader, task };
}

const helpDialog = (page: Page) =>
  page.getByRole("dialog", { name: "Keyboard shortcuts" });

test("? opens Keyboard shortcuts, focuses search, filters locally, runs nothing, and returns focus on close", async ({
  page,
}) => {
  const { project, reader, task } = await setup();
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${project.key}`);
  const rowLink = page
    .getByRole("main")
    .getByRole("link", { name: task.identifier });
  await rowLink.focus();

  await page.keyboard.press("?");
  const dialog = helpDialog(page);
  const search = dialog.getByRole("searchbox", { name: "Find a shortcut" });
  await expect(search).toBeFocused();
  await expect(
    dialog.getByRole("list", { name: "Anywhere and New task" }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("list", { name: "Tasks and selection" }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("list", { name: "Team and Inbox" }),
  ).toBeVisible();
  await expect(dialog.getByText("Create more")).toHaveCount(0);
  await expect(dialog.getByRole("status")).toContainText("28 shortcuts");

  const { violations } = await new AxeBuilder({ page })
    .include('[role="dialog"]')
    .analyze();
  expect(violations).toEqual([]);

  await search.fill("copy git branch");
  await expect(dialog.getByRole("status")).toHaveText("1 shortcut");
  const branchItem = dialog.getByRole("listitem");
  await expect(branchItem).toHaveCount(1);
  await expect(branchItem).toContainText("Copy git branch name");
  await expect(branchItem).toContainText("Control Shift Period");

  const url = page.url();
  await branchItem.click();
  await expect(dialog).toBeVisible();
  expect(page.url()).toBe(url);

  await search.fill("zzzz-no-such-shortcut");
  await expect(dialog.getByRole("listitem")).toHaveCount(0);
  await expect(dialog.getByRole("status")).toHaveText("No matching shortcuts");

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(rowLink).toBeFocused();
});

test("workspace menu and command menu open Keyboard shortcuts, close the menu first, and return focus", async ({
  page,
}) => {
  const { project, reader } = await setup();
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${project.key}`);

  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Keyboard shortcuts" }).click();
  await expect(menu).toHaveCount(0);
  const dialog = helpDialog(page);
  await expect(
    dialog.getByRole("searchbox", { name: "Find a shortcut" }),
  ).toBeFocused();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: workspaceName, exact: true }),
  ).toBeFocused();

  const commandTrigger = page.getByRole("button", { name: "Command menu" });
  await commandTrigger.click();
  const palette = page.getByRole("dialog", { name: "Command menu" });
  await palette.getByRole("combobox").fill("keyboard shortcuts");
  await page.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(commandTrigger).toBeFocused();
});

test("single-key shortcuts off disables ? and marks single-key entries Off while both menus still open help", async ({
  page,
}) => {
  const { project, reader } = await setup();
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${project.key}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.evaluate(
    'localStorage.setItem("resolay.single-key-shortcuts.off", "true")',
  );

  await page.keyboard.press("?");
  const dialog = helpDialog(page);
  await expect(dialog).toHaveCount(0);

  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Keyboard shortcuts" }).click();
  await expect(dialog).toBeVisible();
  const createRow = dialog
    .getByRole("listitem")
    .filter({ hasText: "Create new task" });
  await expect(createRow.getByText("Off", { exact: true })).toBeVisible();
  const commandRow = dialog
    .getByRole("listitem")
    .filter({ hasText: "Open command menu" });
  await expect(commandRow.getByText("Off", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Command menu" });
  await palette.getByRole("combobox").fill("keyboard shortcuts");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
});

test("? does not open Keyboard shortcuts while typing in a text field, and help works offline", async ({
  page,
  context,
}) => {
  const { reader, task } = await setup();
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);

  const comment = page.locator("[data-new-comment]").getByRole("textbox");
  await comment.click();
  await page.keyboard.type("Is this ready?");
  await expect(comment).toContainText("Is this ready?");
  await expect(helpDialog(page)).toHaveCount(0);

  await page.evaluate("document.activeElement?.blur()");
  await context.setOffline(true);
  await page.keyboard.press("?");
  await expect(helpDialog(page)).toBeVisible();
});

test("shows Mac symbols and spoken modifier names on macOS", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { value: "MacIntel" });
  });
  const { project, reader } = await setup();
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${project.key}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

  await page.keyboard.press("?");
  const dialog = helpDialog(page);
  const branchRow = dialog
    .getByRole("listitem")
    .filter({ hasText: "Copy git branch name" });
  await expect(branchRow.locator("kbd")).toHaveText(["⌘", "⇧", "."]);
  await expect(branchRow).toContainText("Command Shift Period");
  const saveViewRow = dialog
    .getByRole("listitem")
    .filter({ hasText: "Save view" });
  await expect(saveViewRow.locator("kbd")).toHaveText(["⌥", "V"]);
  await expect(saveViewRow).toContainText("Option V");
});

test.describe("at 390 pixels", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("narrow drawer closes before opening Keyboard shortcuts, stacks keys above actions, fits without overflow, and returns focus", async ({
    page,
  }) => {
    const { project, reader } = await setup();
    await signIn(page, reader.credentials);
    await page.goto(`/teams/${project.key}`);

    const navButton = page.getByRole("button", { name: "Open navigation" });
    await navButton.click();
    const drawer = page.getByRole("dialog", { name: workspaceName });
    await expect(drawer).toBeVisible();
    await drawer.getByRole("button", { name: workspaceName }).click();
    await page
      .getByRole("menu")
      .getByRole("menuitem", { name: "Keyboard shortcuts" })
      .click();

    await expect(drawer).toHaveCount(0);
    const dialog = helpDialog(page);
    await expect(
      dialog.getByRole("searchbox", { name: "Find a shortcut" }),
    ).toBeFocused();
    await expect(dialog).toBeInViewport({ ratio: 1 });
    await expectNoHorizontalScroll(page);
    expect(
      await dialog.evaluate((node) => node.scrollWidth - node.clientWidth),
    ).toBe(0);

    const firstItem = dialog.getByRole("listitem").first();
    const kbdBox = await firstItem.locator("kbd").first().boundingBox();
    const actionBox = await firstItem
      .getByText("Open command menu")
      .boundingBox();
    expect(kbdBox).not.toBeNull();
    expect(actionBox).not.toBeNull();
    expect((kbdBox?.y ?? 0) + (kbdBox?.height ?? 0)).toBeLessThanOrEqual(
      (actionBox?.y ?? 0) + 1,
    );

    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(navButton).toBeFocused();
  });
});
