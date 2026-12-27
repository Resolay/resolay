import { createTaskRoute } from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, test } from "./test.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

test("My tasks asks for a reload only when a live answer is unreadable", async ({
  page,
  context,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  for (const title of ["Inspect the pier", "Replace the gate"])
    await api.request(createTaskRoute, {
      body: { projectId: project.id, title, assigneeId: reader.user.id },
    });
  await page.goto("/sign-in");
  await expect
    .poll(() => page.evaluate("navigator.serviceWorker.controller !== null"))
    .toBe(true);
  await signIn(page, reader.credentials);
  const rows = page.getByRole("main").locator("[data-row]");
  const warning = page
    .getByRole("status")
    .filter({ hasText: "The server was updated. Reload this page." });
  await expect(rows).toHaveCount(2);
  await expect(warning.getByRole("button", { name: "Reload" })).toHaveCount(0);

  const tasks = "**/api/v1/tasks?*assignee=me*";
  await context.route(tasks, async (route) => {
    const response = await fetchFromItsOwnAddress(route, context);
    const json = await response.json();
    json.data.find(
      (task: { title: string }) => task.title === "Replace the gate",
    ).pullRequestState = "later";
    await route.fulfill({ response, json });
  });
  await page.reload();
  await expect(warning).toBeVisible();
  await expect(page.getByText("Something went wrong")).toBeVisible();
  await page.keyboard.press("Control+k");
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  const reload = warning.getByRole("button", { name: "Reload" });
  await reload.focus();
  await expect(reload).toBeFocused();
  await context.route(
    page.url(),
    async (route) => {
      const response = await fetchFromItsOwnAddress(route, context);
      const html = await response.text();
      await context.unroute(tasks);
      await route.fulfill({
        response,
        body: html.replace("<body>", '<body data-build="updated">'),
      });
    },
    { times: 1 },
  );
  await reload.click();
  await expect(page.locator("body")).toHaveAttribute("data-build", "updated");
  await expect(rows).toHaveCount(2);
  await expect(warning.getByRole("button", { name: "Reload" })).toHaveCount(0);

  await page.evaluate('fetch("/api/v1/projects?limit=1")');
  await expect
    .poll(() =>
      page.evaluate(`(async () => {
    const cache = await caches.open("resolay-api-2");
    if (!(await cache.match("/api/v1/projects?limit=1"))) return false;
    for (const request of await cache.keys()) {
      const url = new URL(request.url);
      if (url.pathname !== "/api/v1/tasks" || url.searchParams.get("assignee") !== "me") continue;
      const saved = await cache.match(request);
      const page = await saved.json();
      if (page.data.length !== 2) continue;
      page.data[0].pullRequestState = "later";
      await cache.put(request, Response.json(page, saved));
      return true;
    }
    return false;
  })()`),
    )
    .toBe(true);
  await context.setOffline(true);
  const saved = page.waitForResponse(tasks);
  await page.reload();
  const response = await saved;
  expect(await response.headerValue("resolay-saved-answer")).toBe("network");
  expect((await response.json()).data[0].pullRequestState).toBe("later");
  await expect(page.getByText("Not available offline")).toBeVisible();
  await expect(warning.getByRole("button", { name: "Reload" })).toHaveCount(0);
});

test.describe("without a saved copy of the app", () => {
  test.use({ serviceWorkers: "block" });
  test("an update while My tasks is open offers a reload for the new settings page", async ({
    page,
  }) => {
    const { api, project } = await workspace();
    const reader = await newReader(api, project);
    await signIn(page, reader.credentials);
    await page.route(
      "**/assets/settings-*.js",
      (route) => route.fulfill({ status: 404 }),
      { times: 1 },
    );
    const menu = await openWorkspaceMenu(page);
    await menu.getByRole("menuitem", { name: "Settings" }).click();
    const reload = page.getByRole("button", { name: "Reload", exact: true });
    await expect(reload).toBeVisible();
    await reload.click();
    await expect(
      page.getByRole("heading", { name: "Notifications", exact: true }),
    ).toBeVisible();
    await expect(reload).toBeHidden();
  });
});
