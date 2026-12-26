import { randomBytes } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import {
  archiveTaskRoute,
  createProjectRoute,
  createTaskRoute,
  type Task,
} from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function team() {
  const { api } = await workspace();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `K${suffix}`, name: `Kiln ${suffix}`, visibility: "private" },
  });
  const me = await newReader(api, project, `Vera ${suffix}`);
  const other = await newReader(api, project, `Otis ${suffix}`);
  const newTask = async (title: string, fields: object = {}) => {
    const body = { projectId: project.id, title, ...fields };
    return (await api.request(createTaskRoute, { body })).task;
  };
  return { api, project, me, other, newTask };
}

const linkOf = (page: Page, task: Task) =>
  page.getByRole("main").getByRole("link", { name: task.identifier });
const buttonOf = (page: Page, task: Task) =>
  page.getByRole("button", { name: `Peek at ${task.identifier}` });
const peekAt = (page: Page, task: Task) =>
  page.getByRole("dialog", { name: `Peek at ${task.identifier}` });
const headingOf = (page: Page, task: Task) =>
  peekAt(page, task).getByRole("heading", {
    name: `Peek at ${task.identifier}`,
  });

for (const layout of ["list", "board"] as const)
  test(`Space on a task of a ${layout} shows it without a request, and Space or Esc goes back to the same place`, async ({
    page,
  }) => {
    const { project, me, other, newTask } = await team();
    for (let index = 0; index < 12; index += 1)
      await newTask(`Filler ${index}`);
    const task = await newTask("Glaze the bowl", {
      assigneeId: me.user.id,
      delegateId: other.user.id,
      description: "Two **thin** coats.\n\n![kiln](https://example.test/k.png)",
    });
    await page.setViewportSize({ width: 1280, height: 480 });
    await signIn(page, me.credentials);
    await page.goto(`/teams/${project.key}?view=${layout}`);
    const link = linkOf(page, task);
    await link.focus();
    await page.keyboard.press("x");
    await expect(link).toHaveAccessibleDescription(/^Selected/);
    const url = page.url();
    const scroll = await page.evaluate("scrollY");
    await page.waitForLoadState("networkidle");
    const sent: string[] = [];
    page.on("request", (request) => sent.push(request.url()));

    await page.keyboard.press("Space");
    const peek = peekAt(page, task);
    await expect(headingOf(page, task)).toBeFocused();
    await expect(
      peek.getByText("Glaze the bowl", { exact: true }),
    ).toBeVisible();
    await expect(peek.locator("dt")).toHaveText([
      "Status",
      "Assignee",
      "Holder",
    ]);
    await expect(peek.locator("dd")).toHaveText([
      "Backlog",
      me.user.displayName,
      other.user.displayName,
    ]);
    await expect(peek).toContainText(
      "Two **thin** coats.\n\n![kiln](https://example.test/k.png)",
      { useInnerText: true },
    );
    await expect(peek.getByText("Description shortened")).toHaveCount(0);
    await expect(peek.getByText("Saved copy")).toHaveCount(0);
    const { violations } = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .analyze();
    expect(violations).toEqual([]);

    await page.keyboard.press("Space");
    await expect(peek).toHaveCount(0);
    await expect(link).toBeFocused();
    await page.keyboard.press("Space");
    await expect(headingOf(page, task)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(peek).toHaveCount(0);
    await expect(link).toBeFocused();
    await expect(link).toHaveAccessibleDescription(/^Selected/);
    expect(page.url()).toBe(url);
    expect(await page.evaluate("scrollY")).toBe(scroll);
    expect(sent.filter((each) => !each.includes("changesOnly=true"))).toEqual(
      [],
    );
  });

test("Space keeps its own meaning on the checkbox, on Close, while a card is dragged and with single-key shortcuts off", async ({
  page,
}) => {
  const { project, me, newTask } = await team();
  const task = await newTask("Wedge the clay");
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  const peek = peekAt(page, task);
  const link = linkOf(page, task);
  const box = page.getByRole("checkbox", { name: `Select ${task.identifier}` });
  await box.focus();
  await page.keyboard.press("Space");
  await expect(box).toBeChecked();
  await expect(peek).toHaveCount(0);

  await link.focus();
  await page.keyboard.press("Space");
  await expect(headingOf(page, task)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(peek.getByRole("button", { name: "Close" })).toBeFocused();
  await page.keyboard.press("Space");
  await expect(peek).toHaveCount(0);
  await expect(link).toBeFocused();

  await page.goto(`/teams/${project.key}?view=board`);
  await link.focus();
  const dataTransfer = await page.evaluateHandle("new DataTransfer()");
  await link.dispatchEvent("dragstart", { dataTransfer });
  await expect(page.locator("[data-dragging]")).toHaveCount(1);
  await page.keyboard.press("Space");
  await expect(peek).toHaveCount(0);
  await link.dispatchEvent("dragend", { dataTransfer });
  await expect(page.locator("[data-dragging]")).toHaveCount(0);
  await page.keyboard.press("Space");
  await expect(headingOf(page, task)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(link).toBeFocused();

  await page.evaluate(
    'localStorage.setItem("resolay.single-key-shortcuts.off", "true")',
  );
  await page.keyboard.press("Space");
  await expect(peek).toHaveCount(0);
  await buttonOf(page, task).focus();
  await page.keyboard.press("Space");
  await expect(headingOf(page, task)).toBeFocused();
});

test("holding Space opens or closes the dialog once and scrolls the page only with single-key shortcuts off", async ({
  page,
}) => {
  const { project, me, newTask } = await team();
  for (let index = 0; index < 20; index += 1) await newTask(`Shard ${index}`);
  const task = await newTask("Hold the ladle");
  await page.setViewportSize({ width: 1280, height: 400 });
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  const link = linkOf(page, task);
  await link.focus();
  await page.evaluate("scrollTo(0, 0)");
  const scrolled = () => page.evaluate<number>("scrollY");
  await expect.poll(scrolled).toBe(0);

  await page.keyboard.down("Space");
  await expect(headingOf(page, task)).toBeFocused();
  await page.keyboard.down("Space");
  await expect(headingOf(page, task)).toBeFocused();
  await page.keyboard.up("Space");
  await page.keyboard.down("Space");
  await expect(link).toBeFocused();
  await page.evaluate(
    'window.kept = []; addEventListener("keydown", (event) => kept.push(event.repeat && event.defaultPrevented))',
  );
  await page.keyboard.down("Space");
  await page.keyboard.down("Space");
  await page.keyboard.up("Space");
  expect(await page.evaluate("kept")).toEqual([true, true]);
  await expect(peekAt(page, task)).toHaveCount(0);
  expect(await scrolled()).toBe(0);

  await page.evaluate(
    'localStorage.setItem("resolay.single-key-shortcuts.off", "true")',
  );
  await page.keyboard.down("Space");
  await page.keyboard.down("Space");
  await page.keyboard.up("Space");
  await expect.poll(scrolled).toBeGreaterThan(0);
  expect(await page.evaluate("kept")).toEqual([true, true, false, false]);
  await expect(peekAt(page, task)).toHaveCount(0);
});

test("the button of a row shows on hover, a long description is cut between characters, and an empty one says so", async ({
  page,
}) => {
  const { project, me, newTask } = await team();
  const long = await newTask("Load the kiln", {
    description: `${"🏺".repeat(1000)}tail`,
  });
  const empty = await newTask("Sweep the floor");
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  await expect(buttonOf(page, long)).toHaveCSS("opacity", "0");
  await linkOf(page, long).hover();
  await expect(buttonOf(page, long)).toHaveCSS("opacity", "1");
  await buttonOf(page, long).click();
  const peek = peekAt(page, long);
  await expect(
    peek.getByText("🏺".repeat(1000), { exact: true }),
  ).toBeVisible();
  await expect(peek.getByText("Description shortened")).toBeVisible();
  await peek.getByRole("button", { name: "Close" }).click();
  await expect(buttonOf(page, long)).toBeFocused();

  await linkOf(page, empty).focus();
  await page.keyboard.press("Space");
  await expect(peekAt(page, empty).getByText("No description")).toBeVisible();
  await expect(peekAt(page, empty).getByText("No holder")).toBeVisible();
});

test("a peeked task that leaves the list closes the dialog and moves the focus to the page heading without scrolling", async ({
  page,
}) => {
  const { api, project, me, newTask } = await team();
  for (let index = 0; index < 12; index += 1) await newTask(`Slip ${index}`);
  const task = await newTask("Fire the test tile");
  await page.setViewportSize({ width: 1280, height: 400 });
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  await linkOf(page, task).focus();
  await page.evaluate("scrollTo(0, 150)");
  await expect.poll(() => page.evaluate("scrollY")).toBe(150);
  const release = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === "/api/v1/tasks",
    async (route) => {
      await release.promise;
      await route.fallback();
    },
  );
  const reading = page.waitForRequest(
    (request) => new URL(request.url()).pathname === "/api/v1/tasks",
  );
  await api.request(archiveTaskRoute, { params: { ref: task.identifier } });
  await reading;
  await page.keyboard.press("Space");
  await expect(headingOf(page, task)).toBeFocused();
  release.resolve();
  await expect(peekAt(page, task)).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  expect(await page.evaluate("scrollY")).toBe(150);
});

test("offline the dialog says that it shows a saved copy", async ({
  page,
  context,
}) => {
  const { project, me, newTask } = await team();
  const task = await newTask("Read the pyrometer");
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  await linkOf(page, task).focus();
  await context.setOffline(true);
  await page.keyboard.press("Space");
  await expect(peekAt(page, task)).toHaveAccessibleDescription("Saved copy");
});

test("at 390 pixels there is no button, and Space opens a dialog that fits", async ({
  page,
}) => {
  const { project, me, newTask } = await team();
  const task = await newTask("W".repeat(120));
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, me.credentials);
  for (const layout of ["list", "board"]) {
    await page.goto(`/teams/${project.key}?view=${layout}`);
    await linkOf(page, task).focus();
    await expect(page.getByTitle("Peek", { exact: true })).toBeHidden();
    await page.keyboard.press("Space");
    await expect(headingOf(page, task)).toBeFocused();
    const peek = peekAt(page, task);
    await expect(peek).toBeInViewport({ ratio: 1 });
    expect(
      await peek.evaluate((node) => node.scrollWidth - node.clientWidth),
    ).toBe(0);
  }
});

test.describe("at 768 pixels by touch", () => {
  test.use({ viewport: { width: 768, height: 600 }, hasTouch: true });

  for (const layout of ["list", "board"] as const)
    test(`the button of a ${layout} opens the dialog, Open task opens the task, and Back returns to its row`, async ({
      page,
    }) => {
      const { project, me, newTask } = await team();
      const task = await newTask("W".repeat(120), {
        description: "Stack the shelves.\n".repeat(50),
      });
      await signIn(page, me.credentials);
      await page.goto(`/teams/${project.key}?view=${layout}`);
      await expect(buttonOf(page, task)).toHaveCSS("opacity", "1");
      await buttonOf(page, task).tap();
      const peek = peekAt(page, task);
      await expect(headingOf(page, task)).toBeFocused();
      expect(
        await peek.evaluate((node) => node.scrollWidth - node.clientWidth),
      ).toBe(0);
      await expect(peek).toBeInViewport({ ratio: 1 });
      const open = peek.getByRole("link", { name: "Open task" });
      await open.scrollIntoViewIfNeeded();
      await expect(open).toBeInViewport({ ratio: 1 });
      await open.tap();
      await expect(page).toHaveURL(new RegExp(`/tasks/${task.identifier}$`));
      await expect(peek).toHaveCount(0);
      await page.goBack();
      await expect(linkOf(page, task)).toBeFocused();
    });
});
