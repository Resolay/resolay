import { createTaskRoute } from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

test("My tasks warns once when a task cannot be shown and keeps the readable tasks", async ({
  page,
  context,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  for (const title of ["Inspect the pier", "Replace the gate"])
    await api.request(createTaskRoute, {
      body: { projectId: project.id, title, assigneeId: reader.user.id },
    });
  await signIn(page, reader.credentials);
  const rows = page.getByRole("main").locator("[data-row]");
  const warning = page.getByText("This page is older than the server");
  await expect(rows).toHaveCount(2);
  await expect(warning).toHaveCount(0);

  const tasks = "**/api/v1/tasks?*assignee=me*";
  await page.route(tasks, async (route) => {
    const response = await fetchFromItsOwnAddress(route, context);
    const json = await response.json();
    json.data.find(
      (task: { title: string }) => task.title === "Replace the gate",
    ).pullRequestState = "later";
    await route.fulfill({ response, json });
  });
  await page.reload();
  await expect(rows).toHaveText([/Inspect the pier/]);
  await expect(warning).toBeVisible();
  await page.getByRole("link", { name: "Created", exact: true }).click();
  await expect(page).toHaveURL("/my-tasks/created");
  await expect(warning).toBeVisible();
  await page.getByRole("link", { name: "Assigned", exact: true }).click();
  await expect(page).toHaveURL("/my-tasks/assigned");
  const reloaded = page.waitForEvent("load");
  await page.getByRole("button", { name: "Reload", exact: true }).click();
  await reloaded;
  await expect(rows).toHaveText([/Inspect the pier/]);
  await expect(warning).toBeVisible();
  await page.unroute(tasks);
  await page.reload();
  await expect(rows).toHaveCount(2);
  await expect(warning).toHaveCount(0);
});
