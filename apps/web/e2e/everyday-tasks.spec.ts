import {
  archiveTaskRoute,
  type CreateTask,
  createAgentRoute,
  createCommentRoute,
  createLabelRoute,
  createProjectRoute,
  createTaskRoute,
  setProjectMemberRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ serviceWorkers: "block" });

async function team() {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `E${suffix}`, name: "Packing room" },
  });
  const reader = await newReader(api, project);
  const task = async (title: string, fields: Partial<CreateTask> = {}) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: project.id, title, ...fields },
      })
    ).task;
  return { api, project, reader, task, path: `/teams/${project.key}` };
}

const linkOf = (page: Page, task: Task) =>
  page.locator(`main a[data-row][href="/tasks/${task.identifier}"]`);

test("Peek shows a comment added while it stays open", async ({ page }) => {
  const { api, project, reader, task, path } = await team();
  const teammate = await newReader(api, project);
  const box = await task("Pack the glass");
  const comment = (body: string) =>
    teammate.api.request(createCommentRoute, {
      params: { ref: box.id },
      body: { body },
    });
  await comment("The paper is ready.");
  await signIn(page, reader.credentials);
  await page.goto(path);
  const followed = page.waitForResponse(
    (reply) => new URL(reply.url()).pathname === "/api/v1/events",
  );
  await linkOf(page, box).focus();
  await followed;
  await page.keyboard.press("Space");
  const latest = page.getByRole("region", { name: "Latest comment" });
  await expect(latest).toContainText("The paper is ready.");
  await comment("The boxes are ready too.");
  await expect(latest).toContainText("The boxes are ready too.", {
    timeout: 18_000,
  });
});

test("Peek keeps the opening order after a teammate reorders the list", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const { api, project, reader, task, path } = await team();
  const teammate = await newReader(api, project);
  const first = await task("Pack the glass", { priority: 2 });
  const next = await task("Pack the paper", { priority: 3 });
  const last = await task("Pack the cloth", { priority: 4 });
  await signIn(page, reader.credentials);
  await page.goto(path);
  const rows = page.locator("main a[data-row]");
  await expect(rows.first()).toHaveAttribute(
    "href",
    `/tasks/${first.identifier}`,
  );
  const followed = page.waitForResponse(
    (reply) => new URL(reply.url()).pathname === "/api/v1/events",
  );
  await linkOf(page, first).focus();
  await followed;
  await page.keyboard.press("Space");
  const peek = page.getByRole("dialog");
  await expect(peek).toContainText(first.title);
  await teammate.api.request(updateTaskRoute, {
    params: { ref: next.id },
    body: { priority: 1 },
  });
  await expect(rows.first()).toHaveAttribute(
    "href",
    `/tasks/${next.identifier}`,
    { timeout: 18_000 },
  );
  await page.keyboard.press("j");
  await expect(peek).toContainText(next.title);
  await page.keyboard.press("j");
  await expect(peek).toContainText(last.title);
  await page.keyboard.press("k");
  await expect(peek).toContainText(next.title);
  await teammate.api.request(archiveTaskRoute, { params: { ref: last.id } });
  await expect(linkOf(page, last)).toHaveCount(0, { timeout: 18_000 });
  await page.keyboard.press("j");
  await expect(peek).toContainText(next.title);
});

test("a late bulk refusal stays beside another write's Undo", async ({
  page,
}) => {
  const { reader, task, path } = await team();
  const first = await task("Pack the glass");
  const second = await task("Pack the paper");
  const third = await task("Pack the cloth");
  const fourth = await task("Pack the books");
  await signIn(page, reader.credentials);
  await page.goto(path);
  const release = Promise.withResolvers<void>();
  let received = 0;
  await page.route("**/api/v1/tasks/*", async (route) => {
    const ref = new URL(route.request().url()).pathname.split("/").at(-1);
    if (
      route.request().method() !== "PATCH" ||
      ![first, second].some(({ identifier }) => identifier === ref)
    )
      return route.fallback();
    received++;
    await release.promise;
    await route.fulfill({
      status: 403,
      contentType: "application/problem+json",
      json: {
        type: "about:blank",
        title: "Forbidden",
        status: 403,
        detail: "This change was refused.",
      },
    });
  });
  const write = async (a: Task, b: Task) => {
    await linkOf(page, a).press("x");
    await linkOf(page, b).press("x");
    await page.keyboard.press("p");
    await page.getByRole("menuitem", { name: "High", exact: true }).click();
  };
  const status = page
    .getByRole("status")
    .filter({ hasText: "Changed priority" });
  try {
    await write(first, second);
    await expect.poll(() => received).toBe(2);
    await page.keyboard.press("Escape");
    await write(third, fourth);
    await expect(status).toContainText("2 tasks");
  } finally {
    release.resolve();
  }
  const refusal = page
    .getByRole("alert")
    .filter({ hasText: "This change was refused." });
  await expect(refusal).toContainText("2 of 2 tasks not changed");
  await expect(status.getByRole("button", { name: "Undo" })).toBeVisible();
  await refusal.getByRole("button", { name: "Dismiss" }).click();
  await expect(refusal).toHaveCount(0);
  await expect(status.getByRole("button", { name: "Undo" })).toBeVisible();
});

test("a pull request state filter keeps matching rows through a connection loss", async ({
  page,
  context,
}) => {
  const { reader, task, path } = await team();
  const open = await task("Pack the glass");
  const closed = await task("Pack the paper");
  await signIn(page, reader.credentials);
  await page.route(
    (url) =>
      url.pathname === "/api/v1/tasks" && url.searchParams.has("project"),
    async (route) => {
      const response = await route.fetch();
      const answer = await response.json();
      for (const row of answer.data) {
        if (row.id === open.id || row.id === closed.id) {
          row.pullRequestCount = 1;
          row.pullRequestState = row.id === open.id ? "open" : "closed";
        }
      }
      await route.fulfill({ response, json: answer });
    },
  );
  await page.goto(`${path}?pullRequest=open`);
  await expect(linkOf(page, open)).toBeVisible();
  await expect(linkOf(page, closed)).toHaveCount(0);
  await setWorkerOffline(context, true);
  await expect(
    page.getByText("You're offline. Showing saved data."),
  ).toBeVisible();
  await expect(linkOf(page, open)).toBeVisible();
  await setWorkerOffline(context, false);
  await expect(
    page.getByText("You're offline. Showing saved data."),
  ).toHaveCount(0);
  await expect(linkOf(page, open)).toBeVisible();
  await expect(linkOf(page, closed)).toHaveCount(0);
});

for (const width of [1280, 390]) {
  test.describe(`at ${width} pixels`, () => {
    test.use({ viewport: { width, height: width === 390 ? 844 : 800 } });

    test("a bulk refusal is announced after opening another page", async ({
      page,
    }) => {
      const { reader, task, path } = await team();
      const first = await task("Pack the glass");
      await task("Pack the paper");
      await signIn(page, reader.credentials);
      await page.goto(path);
      await page.clock.install();
      const release = Promise.withResolvers<void>();
      let received = 0;
      await page.route("**/api/v1/tasks/*", async (route) => {
        if (route.request().method() !== "PATCH") return route.fallback();
        received++;
        await release.promise;
        await route.fulfill({
          status: 403,
          contentType: "application/problem+json",
          json: {
            type: "about:blank",
            title: "Forbidden",
            status: 403,
            detail: "You do not have permission for this change.",
          },
        });
      });
      try {
        await linkOf(page, first).focus();
        await page.keyboard.press("Control+a");
        await page.keyboard.press("p");
        await page.getByRole("menuitem", { name: "High", exact: true }).click();
        await expect.poll(() => received).toBe(2);
        await linkOf(page, first).click();
        await expect(
          page.getByRole("heading", { name: "Pack the glass" }),
        ).toBeVisible();
      } finally {
        release.resolve();
      }
      const notice = page
        .getByRole("alert")
        .filter({ hasText: "You do not have permission for this change." });
      await expect(notice).toContainText(/2 of 2 tasks not changed.*priority/i);
      await expect(notice).toBeInViewport({ ratio: 1 });
      if (width === 1280)
        await page.getByRole("button", { name: "Dismiss" }).click();
      else await page.clock.fastForward(8_000);
      await expect(notice).toHaveCount(0);
    });

    test("a long agent name fits in task properties and has a tooltip", async ({
      page,
    }) => {
      const { api, project, reader, task } = await team();
      const name = "PackingRoomQualityAndInventory".repeat(3);
      const agent = await api.request(createAgentRoute, {
        body: {
          displayName: name,
          handle: `packing-${uniqueSuffix(8)}`,
        },
      });
      await api.request(setProjectMemberRoute, {
        params: { key: project.key, actorId: agent.id },
        body: { role: "member" },
      });
      const box = await task("Pack the glass", { delegateId: agent.id });
      await signIn(page, reader.credentials);
      await page.goto(`/tasks/${box.identifier}`);
      if (width === 390)
        await page.getByRole("button", { name: "Properties" }).click();
      const section = page.getByRole("region", { name: "Properties" });
      const label = section.getByText(name, { exact: false });
      await expect(label).toBeVisible();
      await expect(label).toHaveAttribute("title", new RegExp(name));
      expect(
        await label.evaluate(
          (element) => element.scrollWidth > element.clientWidth,
        ),
      ).toBe(true);
      expect(
        await section.evaluate((element) => element.scrollWidth),
      ).toBeLessThanOrEqual(width === 390 ? 342 : 280);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
    });
  });
}

test("paging in a scrolling filter menu moves focus by a visible page", async ({
  page,
}) => {
  const { api, project, reader, path, task } = await team();
  const box = await task("Pack the glass", { priority: 2 });
  for (let index = 0; index < 20; index++)
    await api.request(createLabelRoute, {
      body: { projectId: project.id, name: `Shelf ${index}`, color: "#334455" },
    });
  await page.setViewportSize({ width: 900, height: 400 });
  await signIn(page, reader.credentials);
  await page.goto(path);
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page
    .getByRole("menuitem", { name: "Labels", exact: true })
    .press("ArrowRight");
  const choices = page.getByRole("menuitemcheckbox");
  await expect(choices).toHaveCount(21);
  await expect(choices.first()).toBeFocused();
  const capacity = await choices
    .first()
    .evaluate((option) =>
      Math.floor(
        (option.closest('[role="menu"]')?.clientHeight ?? 0) /
          option.clientHeight,
      ),
    );
  expect(capacity).toBeGreaterThan(1);
  expect(capacity).toBeLessThan(20);
  await page.keyboard.press("PageDown");
  await expect(choices.nth(capacity)).toBeFocused();
  await page.keyboard.press("PageUp");
  await expect(choices.first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(choices.last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(choices.first()).toBeFocused();
  await choices.evaluateAll((entries, end) => {
    for (const entry of entries.slice(1, end + 1))
      entry.setAttribute("data-disabled", "");
  }, capacity);
  await page.keyboard.press("PageDown");
  await expect(choices.nth(capacity + 1)).toBeFocused();
  await page.keyboard.press("PageUp");
  await expect(choices.first()).toBeFocused();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await linkOf(page, box).press("p");
  await page.getByRole("menuitem", { name: "High", exact: true }).focus();
  expect(
    await page
      .getByRole("menu")
      .evaluate((menu) => menu.scrollHeight <= menu.clientHeight),
  ).toBe(true);
  await page.keyboard.press("PageDown");
  await expect(
    page.getByRole("menuitem", { name: "No priority" }),
  ).toBeFocused();
  await page.keyboard.press("PageUp");
  await expect(page.getByRole("menuitem", { name: "Urgent" })).toBeFocused();
});

test("paging moves the command list and Home and End edit its search field", async ({
  page,
}) => {
  const { reader, path } = await team();
  await page.setViewportSize({ width: 900, height: 320 });
  await signIn(page, reader.credentials);
  await page.goto(path);
  await page.getByRole("button", { name: "Command menu" }).click();
  const field = page.getByRole("combobox", { name: "Command menu" });
  const list = page.getByRole("listbox");
  const options = list.getByRole("option");
  await expect(options.first()).toHaveAttribute("aria-selected", "true");
  const pageEnd = await options.evaluateAll((entries) => {
    const list = entries[0]?.closest('[role="listbox"]');
    const first = entries[0]?.getBoundingClientRect().top ?? 0;
    const limit = first + (list?.clientHeight ?? 0);
    return entries.findLastIndex(
      (entry) => entry.getBoundingClientRect().top <= limit,
    );
  });
  expect(pageEnd).toBeGreaterThan(1);
  expect(pageEnd).toBeLessThan((await options.count()) - 1);
  await field.press("PageDown");
  await expect(options.nth(pageEnd)).toHaveAttribute("aria-selected", "true");
  await expect(options.nth(pageEnd)).toBeInViewport();
  await field.press("PageUp");
  await expect(options.first()).toHaveAttribute("aria-selected", "true");
  await field.fill("task");
  await field.press("Home");
  expect(
    await field.evaluate((input: HTMLInputElement) => input.selectionStart),
  ).toBe(0);
  await field.press("End");
  expect(
    await field.evaluate((input: HTMLInputElement) => input.selectionStart),
  ).toBe(4);
  await field.fill("inbox");
  await expect(options.first()).toHaveText("Go to Inbox");
  await field.press("Control+Enter");
  await expect(
    page.getByRole("heading", { name: "Inbox", exact: true }),
  ).toBeVisible();
});
