import AxeBuilder from "@axe-core/playwright";
import { createProjectRoute, createTaskRoute } from "@resolay/schema";
import { uniqueSuffix, workspaceName } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

test.use({ serviceWorkers: "block" });

async function setup() {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `S${suffix}`, name: `Shortcuts ${suffix}` },
  });
  const reader = await newReader(api, project, `Nora ${suffix}`);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Check the shortcuts",
      assigneeId: reader.user.id,
    },
  });
  return { api, project, reader, task };
}

const helpDialog = (page: Page) =>
  page.getByRole("dialog", { name: "Keyboard shortcuts" });

test("? opens Keyboard shortcuts, focuses search, filters by key and text, runs nothing, and returns focus on close", async ({
  page,
}) => {
  const { project, reader, task } = await setup();
  await openSignedIn(page, reader.api, `/teams/${project.key}`);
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
  const count = await dialog.getByRole("listitem").count();
  await expect(dialog.getByRole("status")).toHaveText(`${count} shortcuts`);

  const { violations } = await new AxeBuilder({ page })
    .include('[role="dialog"]')
    .analyze();
  expect(violations).toEqual([]);

  await search.fill("k");
  const kItems = dialog.getByRole("listitem");
  await expect(kItems).toHaveCount(5);
  await expect(dialog.getByText("Change status")).toHaveCount(0);
  await expect(dialog.getByText("Archive notification")).toHaveCount(0);

  for (const chord of ["Ctrl+K", "⌘K"]) {
    await search.fill(chord);
    await expect(dialog.getByRole("listitem")).toHaveCount(2);
    await expect(dialog.getByText("Open command menu")).toBeVisible();
    await expect(dialog.getByText("Insert or edit link")).toBeVisible();
  }

  await search.fill("Inbox");
  await expect(dialog.getByText("Move to next row")).toBeVisible();
  await expect(dialog.getByText("Move to previous row")).toBeVisible();
  await expect(dialog.getByText("Move between rows")).toBeVisible();
  await expect(dialog.getByText("Open focused task")).toBeVisible();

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
  await openSignedIn(page, reader.api, `/teams/${project.key}`);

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

test("single-key shortcuts off matches real handlers in Inbox, on Inbox-opened tasks, and in Peek", async ({
  page,
}) => {
  const { project, reader, task } = await setup();
  await openSignedIn(page, reader.api, `/teams/${project.key}`);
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
  const row = (text: string) =>
    dialog.getByRole("listitem").filter({ hasText: text });
  await expect(
    row("Create new task").getByText("Off", { exact: true }),
  ).toBeVisible();
  await expect(
    row("Open command menu").getByText("Off", { exact: true }),
  ).toHaveCount(0);
  await expect(row("Close Peek").getByText("Off", { exact: true })).toHaveCount(
    0,
  );
  await expect(
    row("Snooze notification")
      .filter({ hasText: "Focused notification in Inbox" })
      .getByText("Off", { exact: true }),
  ).toHaveCount(0);
  await expect(
    row("Snooze notification")
      .filter({ hasText: "Task opened from Inbox" })
      .getByText("Off", { exact: true }),
  ).toBeVisible();
  await expect(
    row("Archive notification")
      .filter({ hasText: "Focused notification in Inbox" })
      .getByText("Off", { exact: true }),
  ).toHaveCount(0);
  await expect(
    row("Archive notification")
      .filter({ hasText: "Task opened from Inbox" })
      .getByText("Off", { exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  await page
    .getByRole("button", { name: `Peek at ${task.identifier}` })
    .click();
  const peek = page.getByRole("dialog", { name: `Peek at ${task.identifier}` });
  await expect(peek).toBeVisible();
  await page.keyboard.press("Space");
  await expect(peek).toHaveCount(0);

  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Command menu" });
  await palette.getByRole("combobox").fill("keyboard shortcuts");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");

  await page.goto("/inbox");
  const inboxRow = page
    .getByRole("main")
    .getByRole("link", { name: task.identifier });
  await inboxRow.focus();
  await page.keyboard.press("h");
  const snoozeDialog = page.getByRole("dialog", { name: "Snooze until" });
  await expect(snoozeDialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(snoozeDialog).toHaveCount(0);

  await inboxRow.click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${task.identifier}$`));
  await expect(
    page.getByRole("button", { name: "Archive notification" }),
  ).toBeVisible();
  await page.keyboard.press("h");
  await expect(snoozeDialog).toHaveCount(0);
  await page.keyboard.press("Backspace");
  await expect(page).toHaveURL(new RegExp(`/tasks/${task.identifier}$`));
});

test("editor owns ? and Mod+K, selection keys work from page heading, and help works offline", async ({
  page,
  context,
}) => {
  const { api, project, reader, task } = await setup();
  const { task: second } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Second task" },
  });
  await openSignedIn(page, reader.api, `/teams/${project.key}`);
  await page
    .getByRole("checkbox", { name: `Select ${task.identifier}` })
    .click();
  await page
    .getByRole("checkbox", { name: `Select ${second.identifier}` })
    .click();
  await page.getByRole("heading", { level: 1 }).evaluate((el) => {
    (el as HTMLElement).tabIndex = -1;
    (el as HTMLElement).focus();
  });
  await page.keyboard.press("p");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");

  await page.goto(`/tasks/${task.identifier}`);
  const comment = page.locator("[data-new-comment]").getByRole("textbox");
  await comment.click();
  await page.keyboard.type("Is this ready?");
  await expect(comment).toContainText("Is this ready?");
  await expect(helpDialog(page)).toHaveCount(0);

  await page.keyboard.press("Control+a");
  await page.keyboard.press("Control+k");
  await expect(page.locator("[data-link-popover]")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Command menu" })).toHaveCount(
    0,
  );
  await page.keyboard.press("Escape");

  await page.evaluate("document.activeElement?.blur()");
  await setWorkerOffline(context, true);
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
  await openSignedIn(page, reader.api, `/teams/${project.key}`);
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

  test("narrow drawer closes before opening help, Tab reaches the scrollable list, keys stack above actions, and focus returns", async ({
    page,
  }) => {
    const { project, reader } = await setup();
    await openSignedIn(page, reader.api, `/teams/${project.key}`);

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

    await page.keyboard.press("Tab");
    const region = dialog.getByRole("region", { name: "Shortcut list" });
    await expect(region).toBeFocused();
    const before = await region.evaluate((node) => node.scrollTop);
    await page.keyboard.press("PageDown");
    await expect
      .poll(() => region.evaluate((node) => node.scrollTop))
      .toBeGreaterThan(before);

    const commandMenuItem = dialog
      .getByRole("listitem")
      .filter({ hasText: "Open command menu" });
    await commandMenuItem.scrollIntoViewIfNeeded();
    const [kbdBox, actionBox] = await boxesOf(
      commandMenuItem.locator("kbd").first(),
      commandMenuItem.getByText("Open command menu"),
    );
    expect(kbdBox).not.toBeNull();
    expect(actionBox).not.toBeNull();
    expect((kbdBox?.y ?? 0) + (kbdBox?.height ?? 0)).toBeLessThanOrEqual(
      (actionBox?.y ?? 0) + 1,
    );

    const inboxItem = dialog
      .getByRole("listitem")
      .filter({ hasText: "Go to Inbox" });
    await inboxItem.scrollIntoViewIfNeeded();
    const [chordBox, inboxActionBox] = await boxesOf(
      inboxItem.locator("span[aria-hidden]").first(),
      inboxItem.getByText("Go to Inbox", { exact: true }),
    );
    expect((chordBox?.y ?? 0) + (chordBox?.height ?? 0)).toBeLessThanOrEqual(
      (inboxActionBox?.y ?? 0) + 1,
    );
    await expectNoHorizontalScroll(page);

    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(navButton).toBeFocused();
  });
});
