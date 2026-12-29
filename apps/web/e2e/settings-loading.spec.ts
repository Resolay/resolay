import { readdir, readFile } from "node:fs/promises";
import { createTaskRoute, getNotificationSettingsRoute } from "@resolay/schema";
import { apiCacheName } from "../src/offline.ts";
import { admin } from "./instance.ts";
import { workspace } from "./people.ts";
import { openSignedIn, signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

const script = /\/assets\/settings-[^/?]+\.js(?:\?|$)/;
const preferences = "/settings/account/preferences";
const assets = new URL("../dist/assets/", import.meta.url);
const preferenceMessage =
  "Could not save this choice. It applies to this page only.";

function heading(page: Page, name: string) {
  return page.getByRole("heading", { name, level: 1, exact: true });
}

async function openTask(page: Page) {
  const { api, project } = await workspace();
  const title = "Prepare the garden";
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title },
  });
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  await expect(heading(page, title)).toBeVisible();
  return { title, path: `/tasks/${task.identifier}` };
}

for (const serviceWorkers of ["allow", "block"] as const) {
  test.describe(`offline settings with service workers set to ${serviceWorkers}`, () => {
    test.use({ serviceWorkers });

    test("a cold page explains the connection it needs and reloads once online", async ({
      context,
      page,
    }) => {
      const { api } = await workspace();
      await openSignedIn(page, api);
      if (serviceWorkers === "allow") {
        await expect
          .poll(() =>
            page.evaluate(() => navigator.serviceWorker.controller !== null),
          )
          .toBe(true);
      }

      const visits = page.getByRole("navigation", { name: "Settings" });
      const offline = page.getByRole("alert").filter({
        hasText: "This page needs a connection the first time you open it.",
      });
      await setWorkerOffline(context, true);
      const menu = await openWorkspaceMenu(page);
      await menu.getByRole("menuitem", { name: "Settings" }).click();
      await visits.getByRole("link", { name: "Notifications" }).click();
      await expect(
        offline.getByRole("heading", { name: "Notifications" }),
      ).toBeVisible();
      await expect(
        offline.getByRole("button", { name: "Try again" }),
      ).toBeVisible();

      let recovered = 0;
      page.on("response", (response) => {
        if (
          response.ok() &&
          new URL(response.url()).pathname === getNotificationSettingsRoute.path
        )
          recovered += 1;
      });
      await setWorkerOffline(context, false);
      await expect(offline).toBeHidden();
      await expect(heading(page, "Notifications")).toBeVisible();
      const setting = page.getByRole("rowheader", { name: "Assignments" });
      await expect(setting).toBeVisible();
      await visits.getByRole("link", { name: "Preferences" }).click();
      await expect(heading(page, "Preferences")).toBeVisible();
      await setWorkerOffline(context, true);
      await visits.getByRole("link", { name: "Notifications" }).click();
      await expect(setting).toBeVisible();
      await expect(offline).toBeHidden();
      expect(recovered).toBe(1);
    });
  });
}

test.describe("with the service worker", () => {
  test.use({ serviceWorkers: "allow" });

  test("opens preferences offline for the first time", async ({
    context,
    page,
  }) => {
    await page.goto("/sign-in");
    await expect
      .poll(() =>
        page.evaluate(() => navigator.serviceWorker.controller !== null),
      )
      .toBe(true);
    await signIn(page, admin);
    await expect
      .poll(() =>
        page.evaluate(async (name) => {
          const cache = await caches.open(name);
          return (await cache.keys()).map(({ url }) => new URL(url).pathname);
        }, apiCacheName),
      )
      .toEqual(expect.arrayContaining(["/api/v1/instance", "/api/v1/me"]));
    await setWorkerOffline(context, true);
    const loaded = page.waitForResponse(script);
    await page.goto(preferences);
    expect((await loaded).fromServiceWorker()).toBe(true);
    await expect(heading(page, "Preferences")).toBeVisible();
  });
});

test.describe("without the service worker", () => {
  test.use({ serviceWorkers: "block" });

  test("an offline settings script recovers when the browser reconnects", async ({
    context,
    page,
  }) => {
    const { api } = await workspace();
    await openSignedIn(page, api);
    await setWorkerOffline(context, true);
    const menu = await openWorkspaceMenu(page);
    await menu.getByRole("menuitem", { name: "Settings" }).click();
    const visits = page.getByRole("navigation", { name: "Settings" });
    await visits.getByRole("link", { name: "Members" }).click();
    const offline = page.getByRole("alert").filter({
      hasText: "This page needs a connection the first time you open it.",
    });
    await expect(
      offline.getByRole("heading", { name: "Members" }),
    ).toBeVisible();
    const reloaded = page.waitForEvent("load");
    await setWorkerOffline(context, false);
    await reloaded;
    await expect(offline).toBeHidden();
    await expect(heading(page, "Members")).toBeVisible();
  });

  test("the entry omits the account preferences screen", async () => {
    const files = await readdir(assets);
    const index = files.find((file) => /^index-.*\.js$/.test(file));
    const settings = files.find((file) => script.test(`/assets/${file}`));
    if (!index || !settings)
      throw new Error("The entry and settings scripts are required");
    const entryCode = await readFile(new URL(index, assets), "utf8");
    const settingsCode = await readFile(new URL(settings, assets), "utf8");
    expect(
      entryCode.includes(preferenceMessage),
      "Preferences is absent from the entry",
    ).toBe(false);
    expect(
      settingsCode.includes(preferenceMessage),
      "Preferences is in the settings script",
    ).toBe(true);
  });

  for (const [path, name] of [
    [preferences, "Preferences"],
    ["/settings/admin/members", "Members"],
  ] as const) {
    test(`${name} opens and reloads from its own URL`, async ({ page }) => {
      const { api } = await workspace();
      const asked = page.waitForResponse(script);
      await openSignedIn(page, api, path);
      expect((await asked).ok()).toBe(true);
      await expect(heading(page, name)).toBeVisible();
      await page.reload();
      await expect(heading(page, name)).toBeVisible();
      await expect(page).toHaveURL(path);
    });
  }

  test("focus preloads the settings script from a task", async ({ page }) => {
    const release = Promise.withResolvers<void>();
    const asked = page.waitForRequest(script);
    let requested = false;
    await page.route(script, async (route) => {
      requested = true;
      await release.promise;
      await route.fallback();
    });
    const task = await openTask(page);
    expect(requested).toBe(false);
    const menu = await openWorkspaceMenu(page);
    const link = menu.getByRole("menuitem", { name: "Settings" });
    await link.focus();
    try {
      await asked;
      await expect(page).toHaveURL(task.path);
      await page.keyboard.press("Enter");
      await expect(heading(page, "Preferences")).toBeHidden();
    } finally {
      release.resolve();
    }
    await expect(heading(page, "Preferences")).toBeVisible();
    await page.goBack();
    await expect(heading(page, task.title)).toBeVisible();
    await page.goForward();
    await expect(heading(page, "Preferences")).toBeVisible();
  });

  for (const [path, name] of [
    [preferences, "Preferences"],
    ["/settings/admin/members", "Members"],
  ] as const) {
    test(`one retry reloads ${name} after a script failure`, async ({
      page,
    }) => {
      const { api } = await workspace();
      let fail = true;
      await page.route(script, (route) =>
        fail ? route.abort("failed") : route.fallback(),
      );
      let documents = 0;
      page.on("request", (request) => {
        if (request.isNavigationRequest()) documents += 1;
      });
      await openSignedIn(page, api, path);
      const error = heading(page, "Something went wrong");
      const retry = page.getByRole("button", { name: "Try again" });
      await expect(error).toBeVisible();
      expect(documents).toBe(1);

      const reloaded = page.waitForEvent("load");
      await retry.click();
      await reloaded;
      await expect(error).toBeVisible();
      expect(documents).toBe(2);

      fail = false;
      const requested = page.waitForResponse(script);
      await retry.click();
      expect((await requested).ok()).toBe(true);
      await expect(heading(page, name)).toBeVisible();
      expect(documents).toBe(3);
    });
  }

  test("one reload opens settings after a release and keeps an unsent comment", async ({
    page,
  }) => {
    const files = await readdir(assets);
    const old = files.find((file) => script.test(`/assets/${file}`));
    if (!old) throw new Error("The settings script is missing");
    const renewed = "/assets/settings-next.js";
    await page.route(`**${renewed}`, async (route) => {
      const body = await readFile(new URL(old, assets));
      await route.fulfill({ contentType: "text/javascript", body });
    });
    const task = await openTask(page);
    const draft = page.getByRole("textbox", { name: "Comment", exact: true });
    await draft.fill("Keep this draft");
    await page.route(script, async (route) => {
      if (new URL(route.request().url()).pathname === renewed) {
        await route.fallback();
        return;
      }
      const missing = await route.fetch({
        url: new URL("/assets/settings-retired.js", route.request().url()).href,
      });
      expect(missing.status()).toBe(404);
      await route.fulfill({ response: missing });
    });
    await page.route(/\/assets\/index-[^/]+\.js$/, async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        body: (await response.text()).replaceAll(old, "settings-next.js"),
      });
    });
    let documents = 0;
    page.on("request", (request) => {
      if (request.isNavigationRequest()) documents += 1;
    });
    const menu = await openWorkspaceMenu(page);
    await menu.getByRole("menuitem", { name: "Settings" }).click();
    await expect(page).toHaveURL(preferences);
    await expect(heading(page, "Something went wrong")).toBeVisible();
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(heading(page, "Preferences")).toBeVisible();
    expect(documents).toBe(1);
    await page.goBack();
    await expect(page).toHaveURL(task.path);
    await expect(draft).toHaveText("Keep this draft");
  });
});
