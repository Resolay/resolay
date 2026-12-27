import { createTaskRoute, getTaskRoute } from "@resolay/schema";
import { admin } from "./instance.ts";
import { workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

const savedData = "You're offline. Showing saved data.";
const notSaved = "You're offline. This change was not saved.";

async function listWithTask(page: Page) {
  const { api, project } = await workspace();
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Review the delivery schedule" },
  });
  await page.goto("/sign-in");
  await expect
    .poll(() =>
      page.evaluate(() => navigator.serviceWorker.controller !== null),
    )
    .toBe(true);
  await signIn(page, admin);
  await page.goto(`/teams/${project.key}`);
  const link = page.locator(`a[data-row][href="/tasks/${task.identifier}"]`);
  await expect(link).toBeVisible();
  return { api, task, link };
}

async function checkPickers(
  page: Page,
  scope: Locator,
  names: RegExp[],
  showsValue = true,
) {
  for (const name of names) {
    const picker = scope.getByRole("button", { name });
    await expect(picker).toHaveAttribute("aria-disabled", "true");
    await expect(picker).toHaveAccessibleDescription("You're offline");
    if (showsValue) {
      await expect(picker).toBeVisible();
      await expect(picker).toHaveAccessibleName(/: .+/);
      await expect(picker).toHaveCSS("opacity", "1");
      await picker.hover();
      await expect(picker).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(picker).toHaveCSS("cursor", "not-allowed");
    }
    await picker.focus();
    await picker.press("Enter");
    await picker.click({ force: true });
    await expect(picker).toBeFocused();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
}

test("offline property values stay readable and read menus still open", async ({
  page,
  context,
}) => {
  const { link } = await listWithTask(page);
  const row = page.getByRole("listitem").filter({ has: link });
  await setWorkerOffline(context, true);
  await expect(page.getByText(savedData, { exact: true })).toBeVisible();
  await checkPickers(page, row, [/^Status:/, /^Priority:/]);
  await page.getByRole("button", { name: "Display options" }).click();
  await expect(
    page.getByRole("menu", { name: "Display options" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  await setWorkerOffline(context, false);
  await expect(page.getByText(savedData, { exact: true })).toBeHidden();
  await link.click();
  const properties = page.getByRole("region", { name: "Properties" });
  await expect(
    properties.getByRole("button", { name: /^Status:/ }),
  ).toBeVisible();
  await setWorkerOffline(context, true);
  await expect(page.getByText(savedData, { exact: true })).toBeVisible();
  await checkPickers(page, properties, [
    /^Status:/,
    /^Priority:/,
    /^Assignee:/,
    /^Labels:/,
    /^Due date:/,
  ]);
  await checkPickers(page, properties, [/^Delegate to/], false);

  await page.keyboard.press("Control+k");
  const commands = page.getByRole("dialog", { name: "Command menu" });
  await expect(
    commands.getByRole("option", { name: "Write a comment" }),
  ).toBeVisible();
  await expect(
    commands.getByRole("option", { name: "Change status…" }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(commands).toBeHidden();
  await expect(page.getByRole("menu")).toHaveCount(0);
  const actions = page.getByRole("button", { name: "Task actions" });
  await actions.click();
  await expect(page.getByRole("menu", { name: "Task actions" })).toBeVisible();
});

test("a choice in a picker already open when the connection drops is refused", async ({
  page,
  context,
}) => {
  const { api, task, link } = await listWithTask(page);
  await link.click();
  const trigger = page
    .getByRole("region", { name: "Properties" })
    .getByRole("button", { name: /^Status:/ });
  await trigger.click();
  const todo = page.getByRole("menuitem", { name: "Todo", exact: true });
  await expect(todo).toBeVisible();
  await setWorkerOffline(context, true);
  await expect(page.getByText(savedData, { exact: true })).toBeVisible();
  await todo.click();
  await expect(page.getByRole("alert")).toHaveText(notSaved);
  const saved = await api.request(getTaskRoute, { params: { ref: task.id } });
  expect(saved.statusId).toBe(task.statusId);
});

test("an unopened task has a way back when its details are unavailable offline", async ({
  page,
  context,
}) => {
  const { link } = await listWithTask(page);
  await setWorkerOffline(context, true);
  await expect(page.getByText(savedData, { exact: true })).toBeVisible();
  await link.click();
  await expect(
    page.getByText("This task isn't available offline", { exact: true }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Back to My tasks" }).click();
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
});

test("an unopened task reloads when the connection returns", async ({
  page,
  context,
}) => {
  const { link, task } = await listWithTask(page);
  await setWorkerOffline(context, true);
  await expect(page.getByText(savedData, { exact: true })).toBeVisible();
  await link.click();
  await expect(
    page.getByText("This task isn't available offline"),
  ).toBeVisible();

  await setWorkerOffline(context, false);
  await expect(page.getByRole("heading", { name: task.title })).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
});

test("at 390 pixels the task picker keeps keyboard focus when the connection changes", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { link, task } = await listWithTask(page);
  await link.click();
  await expect(page.getByRole("heading", { name: task.title })).toBeVisible();
  const priority = page.getByRole("button", { name: /^Priority:/ });
  await priority.focus();
  await setWorkerOffline(context, true);
  await expect(page.getByText(savedData, { exact: true })).toBeVisible();
  await expect(priority).toBeFocused();
  await priority.press("Space");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await setWorkerOffline(context, false);
  await expect(page.getByText(savedData, { exact: true })).toBeHidden();
  await expect(priority).toBeFocused();
  await priority.press("Space");
  await expect(page.getByRole("menu")).toBeVisible();
});
