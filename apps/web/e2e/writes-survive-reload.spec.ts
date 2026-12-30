import {
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  listCommentsRoute,
  listViewPreferencesRoute,
} from "@resolay/schema";
import { stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { chooseFromChip, propertyChip } from "./property-chips.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

async function openedTask(page: Page) {
  const { api } = await workspace();
  const project = await api.request(createProjectRoute, {
    body: { key: `F${uniqueSuffix().toUpperCase()}`, name: "Fencing" },
  });
  const create = async (title: string) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: project.id, title },
      })
    ).task;
  const task = await create("Paint the fence");
  await stopFollowingChanges(page);
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  await expect(page.getByRole("region", { name: "Properties" })).toBeVisible();
  return {
    task,
    project,
    create,
    comments: (ref = task.id) =>
      api.request(listCommentsRoute, { params: { ref } }),
    stored: () =>
      api.request(getTaskRoute, { params: { ref: task.id }, query: {} }),
  };
}

for (const serviceWorkers of ["block", "allow"] as const) {
  test.describe(`with the service worker ${serviceWorkers === "allow" ? "controlling the page" : "blocked"}`, () => {
    test.use({ serviceWorkers });

    test("a task priority sent before reload reaches the server", async ({
      page,
      browserName,
    }) => {
      test.skip(
        browserName === "webkit",
        "Playwright cannot hold and release a keepalive request across a reload in WebKit.",
      );
      const { task, stored } = await openedTask(page);
      if (serviceWorkers === "allow")
        await expect
          .poll(() =>
            page.evaluate(() => Boolean(navigator.serviceWorker.controller)),
          )
          .toBe(true);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
        if (route.request().method() !== "PATCH") return route.fallback();
        started.resolve();
        await release.promise;
        await route.fallback();
      });
      try {
        await chooseFromChip(
          propertyChip(page.getByRole("main"), "Priority"),
          "High",
        );
        await started.promise;
        expect((await stored()).priority).toBe(task.priority);
        await page.reload();
      } finally {
        release.resolve();
      }
      await expect.poll(async () => (await stored()).priority).toBe(2);
    });
  });
}

test.describe("when two display changes are waiting to be saved together", () => {
  test.use({ serviceWorkers: "block" });

  test("both display choices are saved on reload", async ({ page }) => {
    const { api } = await workspace();
    const team = await api.request(createProjectRoute, {
      body: { key: `D${uniqueSuffix().toUpperCase()}`, name: "Workshop" },
    });
    const reader = await newReader(api, team);
    await openSignedIn(page, reader.api, `/teams/${team.key}`);
    await page.context().unrouteAll();
    await page.getByRole("button", { name: "Display options" }).click();
    const fields = page.getByRole("group", { name: "Display properties" });
    const clock = Date.now();
    await page.clock.install({ time: clock });
    await page.clock.pauseAt(clock + 60_000);
    const stored = async () => {
      const { data } = await reader.api.request(listViewPreferencesRoute, {
        query: { viewType: "allTasks", project: team.key },
      });
      return data.find(({ type }) => type === "user")?.preferences;
    };
    for (const name of ["Labels", "Priority"]) {
      const choice = fields.getByRole("menuitemcheckbox", {
        name,
        exact: true,
      });
      await choice.press("Space");
      await expect(choice).toHaveAttribute("aria-checked", "false");
    }
    expect(await stored()).toBeUndefined();
    await page.reload();
    await expect
      .poll(stored)
      .toMatchObject({ fieldLabels: false, fieldPriority: false });
  });
});

async function watchComments(page: Page) {
  const attempts: boolean[] = [];
  await page.exposeFunction("recordComment", (keepalive: boolean) => {
    attempts.push(keepalive);
  });
  await page.addInitScript(() => {
    const send = window.fetch;
    const browser: Window & {
      recordComment?(value: boolean): Promise<void>;
    } = window;
    window.fetch = (input, init) => {
      const request = new Request(input, init);
      if (
        request.method === "POST" &&
        /^\/api\/v1\/tasks\/[^/]+\/comments$/.test(
          new URL(request.url).pathname,
        )
      )
        void browser.recordComment?.(request.keepalive);
      return send(request);
    };
  });
  return attempts;
}

async function postComment(page: Page, body: string) {
  await page.getByRole("textbox", { name: "Comment", exact: true }).fill(body);
  await page.getByRole("button", { name: "Comment", exact: true }).click();
}

test.describe("when a request needs the regular connection", () => {
  test.use({ serviceWorkers: "block" });

  test("a long comment is sent without keepalive", async ({ page }) => {
    const attempts = await watchComments(page);
    const { comments } = await openedTask(page);
    const body = "庭".repeat(19_000);
    await postComment(page, body);
    await expect
      .poll(async () => (await comments()).data[0]?.body === body)
      .toBe(true);
    expect(attempts).toEqual([false]);
  });

  test("a comment is sent when the browser refuses another keepalive request", async ({
    page,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "This test uses Chromium's keepalive budget.",
    );
    const attempts = await watchComments(page);
    const { task, project, create, comments } = await openedTask(page);
    const other = await create("Paint the gate");
    const occupied = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(
      `**/api/v1/tasks/${task.identifier}/comments`,
      async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        occupied.resolve();
        await release.promise;
        await route.fallback();
      },
    );
    const first = "庭".repeat(14_000);
    const second = "門".repeat(9_000);
    try {
      await postComment(page, first);
      await occupied.promise;
      await page
        .getByRole("navigation", { name: "Breadcrumb" })
        .getByRole("link", { name: project.name, exact: true })
        .click();
      await page
        .getByRole("main")
        .locator(`a[href="/tasks/${other.identifier}"]`)
        .click();
      await postComment(page, second);
      await expect
        .poll(async () => (await comments(other.id)).data[0]?.body === second)
        .toBe(true);
      expect(attempts).toEqual([true, true, false]);
    } finally {
      release.resolve();
    }
    await expect
      .poll(async () => (await comments()).data[0]?.body === first)
      .toBe(true);
  });
});
