import { randomBytes } from "node:crypto";
import { createProjectRoute, createTaskRoute, meRoute } from "@resolay/schema";
import { answered } from "./api.ts";
import { admin } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

async function tabTo(page: Page, target: Locator) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await target.evaluate((element) => element === document.activeElement))
      return;
    await page.keyboard.press("Tab");
  }
  throw new Error("Could not reach the control with the keyboard");
}

test("create, filter, edit, remove a team with tasks, archive and restore", async ({
  page,
}) => {
  const { api } = await workspace();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const first = await api.request(createProjectRoute, {
    body: { key: `A${suffix}`, name: `Coast ${suffix}` },
  });
  const second = await api.request(createProjectRoute, {
    body: { key: `B${suffix}`, name: `Harbor ${suffix}` },
  });
  const me = await api.request(meRoute);
  await signIn(page, admin);
  await page.goto(`/projects?team=${first.key}`);
  await page.getByRole("button", { name: "Create project" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Create project" });
  await dialog.getByLabel("Name").fill(`Shared ${suffix}`);
  await dialog.getByLabel("Lead team").selectOption(first.id);
  await dialog.getByLabel(`${second.name} (${second.key})`).check();
  const created = answered(page, "POST", /\/api\/v1\/outcomes$/);
  await dialog.getByRole("button", { name: "Create project" }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  const outcome = await response.json();
  await expect(page).toHaveURL(`/project/${outcome.id}`);
  await expect(page.getByText("0% ", { exact: true }).first()).toBeVisible();
  await expect(page.getByLabel("Project name")).toHaveValue(`Shared ${suffix}`);
  await page.goto(`/projects?team=${first.key}`);
  const row = page.getByRole("row").filter({ hasText: `Shared ${suffix}` });
  await expect(
    row.getByRole("progressbar", { name: "Progress" }),
  ).toHaveAttribute("value", "0");
  await expect(row).toContainText("0%");
  await row.getByRole("link", { name: `Shared ${suffix}` }).click();
  const patch = async (action: () => Promise<void>) => {
    const reply = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
    await action();
    expect((await reply).status()).toBe(200);
  };
  await patch(async () => {
    await page.getByLabel("Project name").fill(`Revised ${suffix}`);
    await page.getByLabel("Project name").press("Enter");
  });
  await patch(async () => {
    await page.getByRole("button", { name: "State: Backlog" }).click();
    await page.getByRole("menuitem", { name: "Planned" }).click();
  });
  await patch(async () => {
    await page
      .getByRole("button", { name: `Lead team: ${first.name}` })
      .click();
    await page
      .getByRole("menuitem", { name: `${second.name} (${second.key})` })
      .click();
  });
  await patch(async () => {
    await page
      .getByRole("button", { name: `Lead team: ${second.name}` })
      .click();
    await page
      .getByRole("menuitem", { name: `${first.name} (${first.key})` })
      .click();
  });
  await patch(async () => {
    await page.getByRole("button", { name: "Lead: No lead" }).click();
    await page.getByRole("menuitem", { name: me.displayName }).click();
  });
  await patch(() => page.getByLabel("Start date").fill("2026-02-01"));
  await patch(() => page.getByLabel("Target date").fill("2026-03-01"));
  await patch(async () => {
    await page
      .getByRole("textbox", { name: "Description" })
      .fill("A shared goal");
    await page.getByRole("textbox", { name: "Description" }).blur();
  });
  await patch(() =>
    page.getByRole("button", { name: `Remove ${second.name}` }).click(),
  );
  await expect(
    page.getByRole("button", { name: `Remove ${second.name}` }),
  ).toHaveCount(0);
  await patch(async () => {
    await page.getByRole("button", { name: "Add team" }).click();
    await page
      .getByRole("menuitem", { name: `${second.name} (${second.key})` })
      .click();
  });
  await expect(
    page.getByRole("button", { name: `Remove ${second.name}` }),
  ).toBeVisible();
  await api.request(createTaskRoute, {
    body: {
      projectId: second.id,
      outcomeId: outcome.id,
      title: "A linked task",
    },
  });
  await page.reload();
  await expect(page.getByText("A linked task")).toBeVisible();
  await page.getByRole("button", { name: "Display options" }).click();
  await page.getByRole("menuitemradio", { name: "Board" }).click();
  await expect(page.getByRole("region", { name: "Board" })).toContainText(
    "A linked task",
  );
  await page.keyboard.press("Escape");
  const refusal = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await page.getByRole("button", { name: `Remove ${second.name}` }).click();
  expect((await refusal).status()).toBe(409);
  await expect(page.getByRole("alert")).toContainText(
    "Move this team's 1 tasks out of the project first.",
  );
  await expect(
    page.getByRole("button", { name: `Remove ${second.name}` }),
  ).toBeVisible();
  await page.getByRole("link", { name: "View tasks" }).click();
  await expect(page).toHaveURL(new RegExp(`tasksTeam=${second.key}`));
  await expect(page.getByText("A linked task")).toBeVisible();
  await page.getByRole("link", { name: "Show all tasks" }).click();
  await expect(page.getByRole("link", { name: "Show all tasks" })).toHaveCount(
    0,
  );
  const archived = answered(page, "POST", /\/archive$/);
  await page.getByRole("button", { name: "Project actions" }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  expect((await archived).status()).toBe(200);
  const restored = answered(page, "POST", /\/restore$/);
  await page.getByRole("button", { name: "Project actions" }).click();
  await page.getByRole("menuitem", { name: "Restore" }).click();
  expect((await restored).status()).toBe(200);
  await page.goto(`/projects?team=${first.key}`);
  await expect(
    page.getByRole("link", { name: `Revised ${suffix}` }),
  ).toBeVisible();
  await page.getByLabel("Team", { exact: true }).selectOption(second.key);
  await expect(page).toHaveURL(new RegExp(`team=${second.key}`));
  await expect(
    page.getByRole("link", { name: `Revised ${suffix}` }),
  ).toBeVisible();
});

test("narrow navigation and creation work with a keyboard", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, admin);
  await page.goto("/my-tasks/assigned");
  await tabTo(page, page.getByRole("button", { name: "Open navigation" }));
  await page.keyboard.press("Enter");
  await tabTo(
    page,
    page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Projects", exact: true }),
  );
  await page.keyboard.press("Enter");
  await tabTo(
    page,
    page.getByRole("button", { name: "Create project" }).first(),
  );
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("dialog", { name: "Create project" }),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);
  const dialog = page.getByRole("dialog", { name: "Create project" });
  await tabTo(page, dialog.getByLabel("Name"));
  const name = `Keyboard ${randomBytes(3).toString("hex")}`;
  await page.keyboard.type(name);
  await tabTo(page, dialog.getByRole("button", { name: "Create project" }));
  const created = answered(page, "POST", /\/api\/v1\/outcomes$/);
  await page.keyboard.press("Enter");
  expect((await created).status()).toBe(201);
  await expect(page).toHaveURL(/\/project\//);
  await tabTo(page, page.getByRole("button", { name: "Properties" }));
  await page.keyboard.press("Enter");
  await tabTo(page, page.getByRole("button", { name: "State: Backlog" }));
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Planned" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expectNoHorizontalScroll(page);
  await page.goto("/projects");
  const project = page.getByRole("listitem").filter({ hasText: name });
  await expect(project.getByRole("link", { name })).toBeVisible();
  await expect(
    project.getByRole("progressbar", { name: "Progress" }),
  ).toHaveAttribute("value", "0");
  await expect(project).toContainText("0%");
  await expectNoHorizontalScroll(page);
});
