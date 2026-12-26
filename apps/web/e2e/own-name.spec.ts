import { createCommentRoute, createTaskRoute } from "@resolay/schema";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

const preferences = "/settings/account/preferences";

test("changing name on Preferences updates the menu, comments, lists, and an open second tab", async ({
  page,
  context,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project, "Before Name");
  const { task } = await reader.api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Own name task",
      assigneeId: reader.user.id,
    },
  });
  await reader.api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "A note from before" },
  });

  await signIn(page, reader.credentials);
  const secondTab = await context.newPage();
  await secondTab.goto(`/tasks/${task.identifier}`);
  await expect(secondTab.getByText("Before Name").first()).toBeVisible();

  await page.goto(preferences);
  const nameField = page.getByLabel("Name");
  await expect(nameField).toHaveValue("Before Name");

  await nameField.fill("   ");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(nameField).toHaveAttribute("aria-invalid", "true");

  await nameField.fill("  After Name  ");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(nameField).toHaveValue("After Name");

  await page.getByRole("link", { name: "Back to app" }).click();
  await expect(await openWorkspaceMenu(page)).toContainText("After Name");
  await page.keyboard.press("Escape");

  await page.goto(`/tasks/${task.identifier}`);
  await expect(page.getByText("A note from before")).toBeVisible();
  await expect(page.getByText("After Name").first()).toBeVisible();
  await expect(page.getByText("Before Name")).toHaveCount(0);

  await page.goto(`/teams/${project.key}`);
  await expect(page.getByText("Own name task")).toBeVisible();
  await expect(page.getByText("After Name").first()).toBeVisible();
  await expect(page.getByText("Before Name")).toHaveCount(0);

  await secondTab.bringToFront();
  await expect(secondTab.getByText("After Name").first()).toBeVisible({
    timeout: 15_000,
  });
  await expect(secondTab.getByText("Before Name")).toHaveCount(0);
  await expect(await openWorkspaceMenu(secondTab)).toContainText("After Name");
});

test("name can be changed by keyboard and fits at 390 px", async ({ page }) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project, "Key Start");
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, reader.credentials);
  await page.goto(preferences);
  await expectNoHorizontalScroll(page);

  const nameField = page.getByLabel("Name");
  await nameField.focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Key Saved");
  await page.keyboard.press("Enter");
  await expect(nameField).toHaveValue("Key Saved");
  await expectNoHorizontalScroll(page);

  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("link", { name: "Back to app" }).click();
  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(await openWorkspaceMenu(page)).toContainText("Key Saved");
});
