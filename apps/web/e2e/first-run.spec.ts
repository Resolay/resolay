import { expect, test } from "@playwright/test";
import { createTaskRoute, listProjectsRoute, meRoute } from "@resolay/schema";
import { signedInApi } from "./api.ts";
import { authMarkThemes, expectAuthMark, lookOf } from "./auth-mark.ts";
import { admin, setupToken, workspaceName } from "./instance.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

for (const theme of authMarkThemes) {
  test(`the first-run setup page shows the favicon's Keystone mark ${lookOf(theme)} in the ${theme.colorScheme} theme, named Resolay for assistive technology`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme.colorScheme });
    await page.goto(`/setup#token=${setupToken}`);
    await expect(
      page.getByRole("heading", { name: "Set up Resolay" }),
    ).toBeVisible();
    await expectAuthMark(page, theme);
  });
}

test("set up the workspace, sign out and back in, and find a task handed to you in My tasks", async ({
  page,
}) => {
  await page.goto(`/setup#token=${setupToken}`);
  await page.getByLabel("Workspace name").fill(workspaceName);
  await page.getByLabel("Your name").fill(admin.displayName);
  await page.getByLabel("Handle").fill(admin.handle);
  await page.getByLabel("Email").fill(admin.email);
  await page.getByLabel("Password").fill(admin.password);
  await page.getByRole("button", { name: "Create workspace" }).click();

  await expect(page).toHaveURL("/my-tasks/assigned");
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await expect(page.getByText("No open tasks you hold")).toBeVisible();

  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/sign-in");

  const api = await signedInApi(admin);
  const me = await api.request(meRoute);
  const [project] = await api.requestAll(listProjectsRoute);
  if (!project) throw new Error("Setup creates a first project");
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Review the relay handbook",
      priority: 2,
      delegateId: me.id,
    },
  });

  await page.getByLabel("Email").fill(admin.email);
  await page.getByLabel("Password").fill(admin.password);
  await page.getByRole("button", { name: "Sign in" }).click();

  await expect(page).toHaveURL("/my-tasks/assigned");
  const link = page.getByRole("link", { name: task.identifier });
  const row = page.getByRole("listitem").filter({ has: link });
  await expect(link).toContainText("Review the relay handbook");
  await expect(row).toContainText("Delegate");
  await expect(
    row.getByRole("button", { name: "Priority: High" }),
  ).toBeVisible();

  await link.click();
  await expect(page).toHaveURL(`/tasks/${task.identifier}`);
  await expect(
    page.getByRole("heading", { name: "Review the relay handbook" }),
  ).toBeVisible();
});
