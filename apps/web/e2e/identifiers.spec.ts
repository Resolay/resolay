import { createProjectRoute, createTaskRoute } from "@resolay/schema";
import { signedInApi } from "./api.ts";
import { test } from "./empty-workspace.ts";
import { admin } from "./instance.ts";
import { signIn } from "./sign-in.ts";
import { expect } from "./test.ts";

test("a project admin changes the key, and the old task and project URLs open under the new key", async ({
  emptyWorkspace: { page, url },
}) => {
  const api = await signedInApi(admin, undefined, url);
  const project = await api.request(createProjectRoute, {
    body: { key: "BEFORE", name: "Billing" },
  });
  await api.request(createProjectRoute, {
    body: { key: "OTHER", name: "Other" },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Send the invoices" },
  });
  expect(task.identifier).toBe("BEFORE-1");

  await signIn(page, admin);
  await page.goto("/teams/BEFORE/settings");
  const nameAndKey = page.getByRole("region", { name: "Name and key" });
  await expect(nameAndKey).toContainText(
    "Changing the key changes the identifier of every task in this team",
  );
  await expect(nameAndKey).toContainText(
    "Old identifiers and links keep working.",
  );

  await nameAndKey.getByLabel("Key").fill("OTHER");
  await nameAndKey.getByRole("button", { name: "Save" }).click();
  await expect(
    nameAndKey.getByText("Another team uses this key or used it before."),
  ).toBeVisible();
  await expect(page).toHaveURL("/teams/BEFORE/settings");

  await nameAndKey.getByLabel("Name").fill("Invoicing");
  await nameAndKey.getByLabel("Key").fill("AFTER");
  await nameAndKey.getByRole("button", { name: "Save" }).click();
  await expect(page).toHaveURL("/teams/AFTER/settings");
  await expect(
    page.getByRole("link", { name: "AFTER · Invoicing" }),
  ).toBeVisible();
  await expect(nameAndKey.getByLabel("Key")).toHaveValue("AFTER");

  await page.goto("/tasks/BEFORE-1");
  await expect(page).toHaveURL("/tasks/AFTER-1");
  await expect(
    page.getByRole("heading", { name: "Send the invoices" }),
  ).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL("/teams/AFTER/settings");

  await page.goto("/teams/BEFORE?view=board");
  await expect(page).toHaveURL("/teams/AFTER?view=board");
  await expect(page.getByRole("link", { name: "AFTER-1" })).toContainText(
    "Send the invoices",
  );
  await page.goBack();
  await expect(page).toHaveURL("/teams/AFTER/settings");
});

test("a task moved to another project takes that project's next number, and its old URL opens it", async ({
  emptyWorkspace: { page, url },
}) => {
  const api = await signedInApi(admin, undefined, url);
  const source = await api.request(createProjectRoute, {
    body: { key: "FROM", name: "Support" },
  });
  const target = await api.request(createProjectRoute, {
    body: { key: "INTO", name: "Platform" },
  });
  await api.request(createTaskRoute, {
    body: { projectId: target.id, title: "Already in the target" },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: source.id, title: "Rotate the certificates" },
  });
  expect(task.identifier).toBe("FROM-1");

  await signIn(page, admin);
  await page.goto("/tasks/FROM-1");
  await page.getByRole("button", { name: "Task actions" }).click();
  const actions = page.getByRole("menu", { name: "Task actions" });
  await expect(actions.getByRole("menuitem")).toHaveText([
    "Move to team…",
    "Find in comments",
    "Delegate to…",
    "Set parent…",
    "Add blocker…",
    "Add blocked task…",
    "Copy git branch name",
    "Archive task",
  ]);
  await actions.getByRole("menuitem", { name: "Move to team…" }).click();
  const move = page.getByRole("dialog");
  await expect(move).toContainText("FROM-1 keeps opening it");
  await expect(move.getByLabel("Team")).not.toContainText("Support (FROM)");
  await move.getByLabel("Team").selectOption({ label: "Platform (INTO)" });
  await move.getByRole("button", { name: "Move", exact: true }).click();

  await expect(page).toHaveURL("/tasks/INTO-2");
  await expect(move).toBeHidden();
  const heading = page.getByRole("heading", {
    name: "Rotate the certificates",
  });
  await expect(heading).toBeVisible();
  const timeline = page.getByRole("region", { name: "Activity" });
  await expect(timeline).toContainText(
    "Ada Admin moved the task from FROM-1 to INTO-2",
  );
  await expect(timeline).not.toContainText("deleted status");

  await page.goto("/tasks/FROM-1");
  await expect(page).toHaveURL("/tasks/INTO-2");
  await expect(heading).toBeVisible();
});
