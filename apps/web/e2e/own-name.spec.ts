import {
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

const preferences = "/settings/account/preferences";

test("changing name on Preferences updates the menu, comments, and lists, disables Save when unchanged, and shows server length errors", async ({
  page,
  context,
}) => {
  const { api } = await workspace();
  const key = `N${uniqueSuffix().toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `Names ${key}` },
  });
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
  await secondTab.goto(preferences);
  await expect(secondTab.getByRole("button", { name: "Save" })).toBeDisabled();

  await page.goto(preferences);
  const nameField = page.getByLabel("Name");
  const saveButton = page.getByRole("button", { name: "Save" });
  await expect(nameField).toHaveValue("Before Name");
  await expect(saveButton).toBeDisabled();

  await nameField.fill("   ");
  await expect(saveButton).toBeEnabled();
  await saveButton.click();
  await expect(nameField).toHaveAttribute("aria-invalid", "true");

  await nameField.fill("a".repeat(101));
  await expect(nameField).toHaveValue("a".repeat(101));
  await saveButton.click();
  await expect(nameField).toHaveAttribute("aria-invalid", "true");
  await expect(nameField).toHaveAccessibleDescription(/100/);

  await nameField.fill("  After Name  ");
  await saveButton.click();
  await expect(nameField).toHaveValue("After Name");
  await expect(saveButton).toBeDisabled();

  await expect(secondTab.getByRole("button", { name: "Save" })).toBeDisabled();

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
});

test("field is read-only while saving, keyboard save keeps focus in the form, and Preferences fits at 390 px", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project, "Key Start");
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, reader.credentials);
  await page.goto(preferences);
  await expectNoHorizontalScroll(page);

  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  await page.route("**/api/v1/me", async (route) => {
    if (route.request().method() !== "PATCH") {
      await route.continue();
      return;
    }
    started.resolve();
    await release.promise;
    await route.continue();
  });

  const nameField = page.getByLabel("Name");
  const saveButton = page.getByRole("button", { name: "Save" });
  await nameField.focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Key Saved");
  await page.keyboard.press("Tab");
  await expect(saveButton).toBeFocused();
  await page.keyboard.press("Enter");

  await started.promise;
  await expect(nameField).toHaveAttribute("readonly", "");
  release.resolve();

  await expect(saveButton).toBeDisabled();
  await expect(nameField).not.toHaveAttribute("readonly", "");
  await expect(nameField).toBeFocused();
  await expectNoHorizontalScroll(page);

  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("link", { name: "Back to app" }).click();
  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(await openWorkspaceMenu(page)).toContainText("Key Saved");
});
