import { randomBytes } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { createProjectRoute, createTaskRoute } from "@resolay/schema";
import { admin } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

function suffix() {
  return randomBytes(3).toString("hex").toUpperCase();
}

async function expectNoHorizontalScroll(page: Page) {
  expect(
    await page.evaluate<boolean>(
      "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
    ),
  ).toBe(true);
}

test("the sidebar lists Inbox, My tasks, the projects the person has joined and Agents, leaves out a project they have not joined, and reaches each page", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const hidden = await api.request(createProjectRoute, {
    body: { key: `H${suffix()}`, name: `Hidden ${suffix()}` },
  });
  await signIn(page, reader.credentials);

  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(nav).toMatchAriaSnapshot(`
    - navigation "Main":
      - link "Inbox"
      - link "My tasks"
      - button "Projects" [expanded]
      - list:
        - listitem:
          - link "${project.name}"
      - link "Agents"
  `);
  await expect(nav.getByRole("link", { name: hidden.name })).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "My tasks" })).toHaveAttribute(
    "aria-current",
    "page",
  );

  await nav.getByRole("link", { name: "Inbox" }).click();
  await expect(page).toHaveURL("/inbox");
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Inbox" })).toHaveAttribute(
    "aria-current",
    "page",
  );

  const projectLink = nav.getByRole("link", {
    name: project.name,
    exact: true,
  });
  await projectLink.click();
  await expect(page).toHaveURL(`/projects/${project.key}`);
  await expect(
    page.getByRole("heading", { name: project.name, level: 1 }),
  ).toBeVisible();
  await expect(projectLink).toHaveAttribute("aria-current", "page");
  await nav.getByRole("button", { name: "Projects" }).click();
  await expect(nav.getByRole("button", { name: "Projects" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect(projectLink).toBeHidden();

  await nav.getByRole("link", { name: "My tasks" }).click();
  await expect(page).toHaveURL("/my-tasks/assigned");

  const menu = await openWorkspaceMenu(page);
  await expect(menu.getByText("Resolay", { exact: true })).toBeVisible();
  await menu.getByRole("menuitem", { name: "Settings" }).click();
  await expect(page).toHaveURL("/settings/notifications");
  await expect(
    page.getByRole("heading", { name: "Notifications", exact: true }),
  ).toBeVisible();
});

test("/ replaces its history entry with /my-tasks/assigned, which lists the open tasks the person holds under My tasks with the Assigned tab", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const title = `Sort the mail ${suffix()}`;
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title, assigneeId: reader.user.id },
  });
  await signIn(page, reader.credentials);

  await page.goto("/inbox");
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await page.goto("/");
  await expect(page).toHaveURL("/my-tasks/assigned");
  await expect(
    page.getByRole("heading", { name: "My tasks", level: 1 }),
  ).toBeVisible();
  const tabs = page.getByRole("navigation", { name: "My tasks" });
  await expect(tabs.getByRole("link")).toHaveText([
    "Assigned",
    "Created",
    "Subscribed",
    "Activity",
  ]);
  await expect(tabs.getByRole("link", { name: "Assigned" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  const link = page.getByRole("link", { name: task.identifier });
  await expect(link).toContainText(title);
  await expect(page.getByRole("listitem").filter({ has: link })).toContainText(
    "Assignee",
  );

  await page.goBack();
  await expect(page).toHaveURL("/inbox");
});

test("below 768 pixels a drawer replaces the sidebar: focus stays inside it, Escape closes it and returns focus to its trigger, choosing a page closes it, and nothing scrolls sideways at 390 pixels", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, admin);
  const trigger = page.getByRole("button", { name: "Open navigation" });
  await expect(trigger).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Main" })).toBeHidden();
  await expectNoHorizontalScroll(page);

  await trigger.click();
  const drawer = page.getByRole("dialog");
  await expect(drawer.getByRole("navigation", { name: "Main" })).toBeVisible();
  for (let press = 0; press < 12; press++) {
    await page.keyboard.press("Tab");
    expect(
      await drawer.evaluate((element) =>
        element.contains(element.ownerDocument.activeElement),
      ),
    ).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(trigger).toBeFocused();

  await page.keyboard.press("Enter");
  await drawer.getByRole("link", { name: "Inbox" }).click();
  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL("/inbox");
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await expect(trigger).not.toBeFocused();
  await expectNoHorizontalScroll(page);

  await trigger.click();
  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Settings" }).click();
  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL("/settings/notifications");

  const settingsControl = page.getByRole("button", { name: "Settings" });
  await settingsControl.click();
  await expect(drawer).toBeVisible();
  await page.setViewportSize({ width: 768, height: 844 });
  await expect(drawer).toBeHidden();
  await expect(settingsControl).toBeHidden();
  await expect(
    page.getByRole("navigation", { name: "Settings" }),
  ).toBeVisible();
});

test("a direct task link opens the task after signing in, and Sign out in the workspace menu returns to the sign-in page", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const title = `Renew the lease ${suffix()}`;
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title },
  });

  await page.goto(`/tasks/${task.identifier}`);
  await page.getByLabel("Email").fill(admin.email);
  await page.getByLabel("Password").fill(admin.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`/tasks/${task.identifier}`);
  await expect(page.getByRole("heading", { name: title })).toBeVisible();

  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/sign-in");
});
