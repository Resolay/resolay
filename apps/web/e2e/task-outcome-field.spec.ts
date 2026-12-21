import { randomBytes } from "node:crypto";
import {
  archiveOutcomeRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
} from "@resolay/schema";
import { answered } from "./api.ts";
import { admin } from "./instance.ts";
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

async function setup() {
  const { api } = await workspace();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const team = await api.request(createProjectRoute, {
    body: { key: `T${suffix}`, name: `Team ${suffix}` },
  });
  const other = await api.request(createProjectRoute, {
    body: { key: `O${suffix}`, name: `Other ${suffix}` },
  });
  const first = await api.request(createOutcomeRoute, {
    body: { name: `First ${suffix}`, leadTeamId: team.id },
  });
  const second = await api.request(createOutcomeRoute, {
    body: { name: `Second ${suffix}`, leadTeamId: team.id },
  });
  const elsewhere = await api.request(createOutcomeRoute, {
    body: { name: `Elsewhere ${suffix}`, leadTeamId: other.id },
  });
  const shared = await api.request(createOutcomeRoute, {
    body: {
      name: `Shared ${suffix}`,
      leadTeamId: team.id,
      teamIds: [other.id],
    },
  });
  return { api, team, other, first, second, elsewhere, shared };
}

test("set, change and clear the project with the keyboard, and show a refusal", async ({
  page,
}) => {
  const { api, team, first, second, elsewhere } = await setup();
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: team.id, title: "Project property" },
  });
  await signIn(page, admin);
  await page.goto(`/tasks/${task.identifier}`);
  const picker = () => page.getByRole("button", { name: /^Project:/ });
  await tabTo(page, picker());
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: first.name })).toBeVisible();
  await expect(
    menu.getByRole("menuitem", { name: elsewhere.name }),
  ).toHaveCount(0);
  const selected = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await page.keyboard.press("End");
  await expect(menu.getByRole("menuitem", { name: first.name })).toBeFocused();
  await page.keyboard.press("Enter");
  const selection = await selected;
  expect(selection.status()).toBe(200);
  expect(selection.request().headers()["if-match"]).toBe(`"${task.version}"`);
  await expect(page.getByRole("link", { name: first.name })).toBeVisible();
  await expect(page.getByText(`Added to project ${first.name}`)).toBeVisible();
  await picker().press("Enter");
  const changed = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  expect((await changed).status()).toBe(200);
  await expect(page.getByRole("link", { name: second.name })).toBeVisible();
  await expect(
    page.getByText(`Removed from project ${first.name}`),
  ).toBeVisible();
  await expect(page.getByText(`Added to project ${second.name}`)).toBeVisible();
  await picker().press("Enter");
  const cleared = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  expect((await cleared).status()).toBe(200);
  await expect(picker()).toHaveText("No project");
  await picker().press("Enter");
  await expect(menu.getByRole("menuitem", { name: first.name })).toBeVisible();
  await api.request(archiveOutcomeRoute, { params: { id: first.id } });
  const refused = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  const refusal = await refused;
  expect(refusal.status()).toBe(422);
  const problem = await refusal.json();
  await expect(page.getByRole("alert")).toContainText(
    problem.detail ?? problem.title,
  );
  await expect(picker()).toHaveText("No project");
});

test("compose offers projects for the selected team and a move clears the link", async ({
  page,
}) => {
  const { team, other, first, elsewhere, shared } = await setup();
  await signIn(page, admin);
  await page.goto(`/teams/${team.key}`);
  await page.getByRole("button", { name: "Create new task" }).click();
  const dialog = page.getByRole("dialog", { name: "New task" });
  const teamSelect = dialog.getByRole("combobox", { name: "Team" });
  const projectSelect = dialog.getByRole("combobox", { name: "Project" });
  await expect(
    projectSelect.getByRole("option", { name: first.name }),
  ).toHaveCount(1);
  await expect(
    projectSelect.getByRole("option", { name: elsewhere.name }),
  ).toHaveCount(0);
  await projectSelect.selectOption(shared.id);
  await teamSelect.selectOption(other.id);
  await expect(projectSelect).toHaveValue(shared.id);
  await projectSelect.selectOption(elsewhere.id);
  await teamSelect.selectOption(team.id);
  await expect(projectSelect).toHaveValue("");
  await projectSelect.selectOption(first.id);
  await dialog
    .getByRole("textbox", { name: "Title" })
    .fill("Composed project task");
  const created = answered(page, "POST", /\/api\/v1\/tasks$/);
  await dialog.getByRole("button", { name: "Create task" }).click();
  expect((await created).status()).toBe(201);
  await expect(
    page.getByRole("button", { name: `Project: ${first.name}` }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Task actions" }).click();
  await page.getByRole("menuitem", { name: "Move to team…" }).click();
  const move = page.getByRole("dialog", { name: /Move/ });
  await move.getByLabel("Team").selectOption(other.id);
  const moved = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await move.getByRole("button", { name: "Move" }).click();
  expect((await moved).status()).toBe(200);
  await expect(
    page.getByRole("button", { name: "Project: No project" }),
  ).toBeVisible();
  await expect(
    page.getByText(`Removed from project ${first.name}`),
  ).toBeVisible();
});
