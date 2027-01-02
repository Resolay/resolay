import { createTaskRoute } from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signInWithoutChanges } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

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
  await signInWithoutChanges(page, reader.credentials);
  const rows = page.getByRole("main").locator("[data-row]");
  const warning = page
    .getByRole("status")
    .filter({ hasText: "The server was updated. Reload this page." });
  await expect(rows).toHaveCount(2);
  await expect(warning.getByRole("button", { name: "Reload" })).toHaveCount(0);

  const tasks = "**/api/v1/tasks?*assignee=me*";
  let mocking = true;
  await context.route(tasks, async (route) => {
    if (!mocking) return route.fallback();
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
      mocking = false;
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

  await page.evaluate(`(async () => {
    const { id } = await (await fetch("/api/v1/me")).json();
    await fetch("/api/v1/projects?limit=1", { headers: { "Resolay-Expected-User": id } });
  })()`);
  await expect
    .poll(() =>
      page.evaluate(`(async () => {
    const cache = await caches.open("resolay-api-2");
    if (!(await cache.match("/api/v1/projects?limit=1"))) return false;
    for (const request of await cache.keys()) {
      const url = new URL(request.url);
      if (url.pathname !== "/api/v1/tasks" || url.searchParams.get("assignee") !== "me") continue;
      const saved = await cache.match(request);
      if (!saved) continue;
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
  await setWorkerOffline(context, true);
  const saved = page.waitForResponse(tasks);
  await page.reload();
  const response = await saved;
  expect(await response.headerValue("resolay-saved-answer")).toBe("network");
  expect((await response.json()).data[0].pullRequestState).toBe("later");
  await expect(page.getByText("Not available offline")).toBeVisible();
  await expect(warning.getByRole("button", { name: "Reload" })).toHaveCount(0);
});
