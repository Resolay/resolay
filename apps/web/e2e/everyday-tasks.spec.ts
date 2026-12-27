import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  type CreateTask,
  createAgentRoute,
  createCommentRoute,
  createLabelRoute,
  createProjectRoute,
  createTaskRoute,
  setProjectMemberRoute,
  type Task,
} from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ colorScheme: "light", serviceWorkers: "block" });

async function team() {
  const { api } = await workspace();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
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

async function capture(page: Page, name: string, width: number) {
  const directory = process.env.RESOLAY_EVERYDAY_CAPTURES;
  if (directory)
    await page.screenshot({ path: join(directory, `${name}-${width}.png`) });
}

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
      await expect(notice).toContainText(/priority.*2 of 2/i);
      await expect(notice).toBeInViewport({ ratio: 1 });
      await capture(page, "bulk-refusal", width);
      if (width === 1280)
        await page.getByRole("button", { name: "Dismiss" }).click();
      else await page.clock.fastForward(8_000);
      await expect(notice).toHaveCount(0);
    });

    test("an online-only filter explains why its results are unavailable offline", async ({
      page,
      context,
    }) => {
      const { reader, task, path } = await team();
      const box = await task("Pack the glass", { priority: 2 });
      await signIn(page, reader.credentials);
      await page.goto(`${path}?pullRequest=open`);
      await expect(
        page.getByText("No tasks match these filters"),
      ).toBeVisible();
      await context.setOffline(true);
      await expect(
        page.getByText("These filters are unavailable offline"),
      ).toBeVisible();
      await capture(page, "offline-filter", width);
      const filter = page.getByRole("button", { name: "Filter", exact: true });
      await filter.click();
      await page
        .getByRole("menuitem", { name: "Priority", exact: true })
        .press("ArrowRight");
      await page
        .getByRole("menuitemcheckbox", { name: "High", exact: true })
        .click();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: /remove.*pull request/i }).click();
      await expect(linkOf(page, box)).toBeVisible();
    });

    test("a long agent name fits in task properties and has a tooltip", async ({
      page,
    }) => {
      const { api, project, reader, task } = await team();
      const name = "PackingRoomQualityAndInventory".repeat(3);
      const agent = await api.request(createAgentRoute, {
        body: {
          displayName: name,
          handle: `packing-${randomBytes(4).toString("hex")}`,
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
      await capture(page, "agent-name", width);
    });
  });
}

test("paging in a scrolling filter menu moves focus by a visible page", async ({
  page,
}) => {
  const { api, project, reader, path } = await team();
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
  const capacity = await options
    .first()
    .evaluate((option) =>
      Math.floor(
        (option.closest('[role="listbox"]')?.clientHeight ?? 0) /
          option.clientHeight,
      ),
    );
  expect(capacity).toBeGreaterThan(1);
  expect(await options.count()).toBeGreaterThan(capacity);
  await field.press("PageDown");
  const selected = list.getByRole("option", { selected: true });
  await expect(selected).not.toHaveAttribute(
    "id",
    (await options.first().getAttribute("id")) ?? "",
  );
  await expect(selected).toBeInViewport();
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
});
