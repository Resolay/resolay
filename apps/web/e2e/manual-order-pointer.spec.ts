import {
  createProjectRoute,
  createTaskRoute,
  createViewPreferencesRoute,
  listStatusesRoute,
  reorderTaskRoute,
  type Task,
} from "@resolay/schema";
import { returnToWindow } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf } from "./layout.ts";
import { workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ serviceWorkers: "block" });

const patch = /\/api\/v1\/teams\/[^/]+\/task-order$/;
const hold = "[data-dragging]";
const gap = "[data-order-gap]";
const handle = (page: Page, task: Task) =>
  page.getByRole("button", { name: `Move ${task.identifier}`, exact: true });
const row = (page: Page, task: Task) =>
  page.locator("li").filter({ has: page.locator(`[data-row="${task.id}"]`) });
const orderOf = (loc: Locator) => loc.locator("[id$=title]");

async function setup(page: Page, count = 3) {
  const { api } = await workspace();
  const team = await api.request(createProjectRoute, {
    body: { key: `P${uniqueSuffix().toUpperCase()}`, name: "Planning team" },
  });
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: team.key },
  });
  const todo = statuses.find(({ type }) => type === "unstarted");
  const started = statuses.find(({ type }) => type === "started");
  if (!todo || !started) throw new Error("Missing task statuses");
  const add = async (title: string, statusId = todo.id) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: team.id, title, statusId },
      })
    ).task;
  const a = await add("Plan A");
  const b = await add("Plan B");
  const c = await add("Plan C");
  for (let i = 3; i < count; i++) await add(`Plan ${i}`);
  const outside = await add("Other group", started.id);
  await api.request(createViewPreferencesRoute, {
    body: {
      project: team.key,
      type: "workspace",
      viewType: "allTasks",
      preferences: { taskGrouping: "status", orderManually: true },
    },
  });
  await openSignedIn(page, api, `/teams/${team.key}`);
  const bodies: unknown[] = [];
  await page.route(patch, (route) => {
    bodies.push(route.request().postDataJSON());
    return route.continue();
  });
  return {
    api,
    team,
    a,
    b,
    c,
    outside,
    bodies,
    group: page.getByRole("region", { name: "Todo", exact: true }),
  };
}

async function point(loc: Locator, y = 0.5) {
  const [box] = await boxesOf(loc);
  return { x: box.x + box.width / 2, y: box.y + box.height * y };
}

async function begin(page: Page, from: Locator, to: Locator, side = 0.25) {
  const start = await point(from);
  const end = await point(to, side);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y);
  await expect(page.locator(hold)).toBeVisible();
}

async function moved(page: Page, task: Task, side: string, anchor: Task) {
  await expect(
    page.getByRole("status").filter({
      hasText: `${task.identifier} moved ${side} ${anchor.identifier}`,
    }),
  ).toBeVisible();
}

test.describe("mouse on a narrow list", () => {
  test.use({ viewport: { width: 390, height: 840 } });

  test("drops at the top and bottom once, with an undo and keyboard focus", async ({
    page,
  }, info) => {
    const { a, b, c, group, bodies } = await setup(page);
    await begin(page, handle(page, b), row(page, a));
    const first = await point(row(page, a), 0);
    await page.mouse.move(first.x, first.y - 3);
    await expect(page.locator(gap)).toHaveCount(0);
    await expect(page.locator(hold)).toBeVisible();
    await page.mouse.move(first.x, first.y + 3);
    await expect(row(page, a)).toHaveAttribute("data-order-gap", "before");
    if (info.repeatEachIndex === 0)
      await group.screenshot({ path: info.outputPath("drag-390.png") });
    await page.mouse.up();
    await moved(page, b, "before", a);
    await expect(handle(page, b)).toBeFocused();
    await expect(orderOf(group)).toHaveText([b.title, a.title, c.title]);
    await begin(page, handle(page, b), row(page, c), 0.75);
    await page.mouse.up();
    await moved(page, b, "after", c);
    await expect(orderOf(group)).toHaveText([a.title, c.title, b.title]);
    expect(bodies).toEqual([
      { taskId: b.id, before: a.id },
      { taskId: b.id, after: c.id },
    ]);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(orderOf(group)).toHaveText([b.title, a.title, c.title]);
  });
});

test("releasing outside the group sends no move", async ({ page }) => {
  const { a, b, c, outside, group, bodies } = await setup(page);
  await begin(page, handle(page, b), row(page, a));
  const other = await point(row(page, outside));
  await page.mouse.move(other.x, other.y);
  await expect(page.locator(gap)).toHaveCount(0);
  await expect(page.locator(hold)).toBeVisible();
  await page.mouse.up();
  await expect(page.locator(hold)).toHaveCount(0);
  await expect(orderOf(group)).toHaveText([a.title, b.title, c.title]);
  expect(bodies).toEqual([]);
});

for (const cancel of [
  "Escape",
  "pointercancel",
  "same place",
  "offline",
  "selection",
]) {
  test(`sends no move when ending a drag with ${cancel}`, async ({ page }) => {
    const { a, b, c, group, bodies } = await setup(page);
    await begin(page, handle(page, b), row(page, a));
    if (cancel === "Escape") {
      await page.keyboard.press("Escape");
    } else if (cancel === "pointercancel") {
      await handle(page, b).dispatchEvent("pointercancel");
    } else if (cancel === "same place") {
      const old = await point(row(page, a), 0.75);
      await page.mouse.move(old.x, old.y);
      await expect(row(page, a)).toHaveAttribute("data-order-gap", "after");
    } else if (cancel === "offline") {
      await setWorkerOffline(page.context(), true);
      await expect(handle(page, b)).toHaveAttribute("aria-disabled", "true");
    } else {
      await page
        .getByRole("checkbox", { name: `Select ${c.identifier}` })
        .press("Space");
      await expect(handle(page, b)).toHaveCount(0);
    }
    if (cancel !== "same place")
      await expect(page.locator(hold)).toHaveCount(0);
    await page.mouse.up();
    await expect(page.locator(gap)).toHaveCount(0);
    await expect(orderOf(group)).toHaveText([a.title, b.title, c.title]);
    expect(bodies).toEqual([]);
  });
}

test("a click opens only the move menu", async ({ page }) => {
  const { b, bodies } = await setup(page);
  await handle(page, b).click();
  await expect(
    page.getByRole("menuitem", { name: "Move up", exact: true }),
  ).toBeVisible();
  await expect(page.locator(hold)).toHaveCount(0);
  expect(bodies).toEqual([]);
});

test("a server read during the drag keeps the pictured rows and their anchors", async ({
  page,
}, info) => {
  const { api, team, a, b, c, group, bodies } = await setup(page);
  await begin(page, handle(page, b), row(page, a));
  await api.request(reorderTaskRoute, {
    params: { key: team.key },
    body: { taskId: c.id, before: a.id },
  });
  const refresh = page.waitForResponse(
    async (r) =>
      new URL(r.url()).searchParams.get("sort") === "manual" &&
      r.ok() &&
      (await r.json()).data[0]?.id === c.id,
  );
  await returnToWindow(page);
  await refresh;
  await expect(orderOf(group)).toHaveText([a.title, b.title, c.title]);
  if (info.repeatEachIndex === 0)
    await group.screenshot({ path: info.outputPath("drag-1280.png") });
  await page.mouse.up();
  await moved(page, b, "before", a);
  await expect(orderOf(group)).toHaveText([c.title, b.title, a.title]);
  expect(bodies).toEqual([{ taskId: b.id, before: a.id }]);
});

for (const width of [1280, 390]) {
  test.describe(`edge scrolling at ${width}px`, () => {
    test.use({ viewport: { width, height: 840 } });

    test("scrolls in both directions and stops at the group edges", async ({
      page,
    }) => {
      const { a, b, group, bodies } = await setup(page, 24);
      const rows = group.locator("ul");
      const bounds = () =>
        rows.evaluate((list) => {
          const { top, bottom } = list.getBoundingClientRect();
          const inset =
            document.querySelector("header.sticky")?.getBoundingClientRect()
              .bottom ?? 0;
          return { top: top - inset, bottom: bottom - innerHeight };
        });
      const atRest = () =>
        page.evaluate(
          () =>
            new Promise<number>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve(scrollY)),
              ),
            ),
        );
      const initial = await bounds();
      await begin(page, handle(page, b), row(page, a));
      const { x } = await point(group);
      const edge = await page.evaluate(() => innerHeight - 12);
      await page.mouse.move(x, edge);
      await expect
        .poll(async () => Math.abs((await bounds()).bottom))
        .toBeLessThan(1);
      const down = await page.evaluate(() => scrollY);
      expect(down).toBeGreaterThan(0);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollHeight - innerHeight,
        ),
      ).toBeGreaterThan(down);
      expect(await atRest()).toBe(down);
      await page.mouse.move(x, 12);
      if (width === 390)
        expect(
          await page.evaluate(
            (at) =>
              !!document.elementFromPoint(at, 12)?.closest("header.sticky"),
            x,
          ),
        ).toBe(true);
      await expect
        .poll(async () => Math.abs((await bounds()).top))
        .toBeLessThan(1);
      const up = await page.evaluate(() => scrollY);
      expect(up).toBeLessThan(down);
      expect(await atRest()).toBe(up);
      expect(initial.top).toBeGreaterThan(0);
      await expect(page.locator(hold)).toBeVisible();
      await page.keyboard.press("Escape");
      await page.mouse.up();
      expect(bodies).toEqual([]);
    });
  });
}

test.describe("touch on a narrow list", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("a tap opens the menu, and a touch drag starts with movement and can be canceled", async ({
    page,
    browserName,
  }) => {
    const { a, b, c, group, bodies } = await setup(page);
    const from = handle(page, c);
    await from.tap();
    await expect(
      page.getByRole("menuitem", { name: "Move up", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    const start = await point(from);
    const end = await point(row(page, a), 0.25);
    if (browserName === "chromium") {
      const session = await page.context().newCDPSession(page);
      const drag = async () => {
        await session.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [start],
        });
        await session.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [end],
        });
        await expect(row(page, a)).toHaveAttribute("data-order-gap", "before");
      };
      await drag();
      await session.send("Input.dispatchTouchEvent", {
        type: "touchCancel",
        touchPoints: [],
      });
      await expect(page.locator(hold)).toHaveCount(0);
      await expect(page.locator(gap)).toHaveCount(0);
      await expect(orderOf(group)).toHaveText([a.title, b.title, c.title]);
      expect(bodies).toEqual([]);
      await drag();
      await session.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      await session.detach();
    } else {
      await from.evaluate((button) => {
        button.setPointerCapture = () => {};
      });
      const touch = {
        pointerType: "touch",
        pointerId: 10,
        isPrimary: true,
        button: 0,
      };
      await from.dispatchEvent("pointerdown", {
        ...touch,
        clientX: start.x,
        clientY: start.y,
      });
      await expect(page.locator(hold)).toHaveCount(0);
      await from.dispatchEvent("pointermove", {
        ...touch,
        clientX: end.x,
        clientY: end.y,
      });
      await expect(row(page, a)).toHaveAttribute("data-order-gap", "before");
      await from.dispatchEvent("pointerup", {
        ...touch,
        clientX: end.x,
        clientY: end.y,
      });
    }
    await moved(page, c, "before", a);
    await expect(orderOf(group)).toHaveText([c.title, a.title, b.title]);
    expect(bodies).toEqual([{ taskId: c.id, before: a.id }]);
  });

  test("touch selects a row and all tasks from a docked bar, with room to reach the last row", async ({
    page,
    browserName,
  }, info) => {
    test.skip(
      browserName !== "chromium",
      "Native touch input uses Chromium CDP.",
    );
    const { a, bodies } = await setup(page, 24);
    const checkbox = page.getByRole("checkbox", {
      name: `Select ${a.identifier}`,
      exact: true,
    });
    const [select, grip, link] = await boxesOf(
      checkbox,
      handle(page, a),
      row(page, a).locator("a[data-row]"),
    );
    expect(select.width).toBeGreaterThanOrEqual(44);
    expect(select.height).toBeGreaterThanOrEqual(44);
    expect(select.x + select.width).toBeLessThanOrEqual(grip.x);
    expect(grip.x + grip.width).toBeLessThanOrEqual(link.x);
    await page.screenshot({ path: info.outputPath("row-controls-390.png") });

    const session = await page.context().newCDPSession(page);
    const beside = await point(row(page, a).locator("a[data-row]"));
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [beside],
    });
    await session.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ ...beside, y: beside.y - 110 }],
    });
    await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0);
    await session.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await session.detach();
    expect(bodies).toEqual([]);

    await checkbox.tap({ position: { x: 2, y: 22 } });
    await expect(checkbox).toBeChecked();
    const selectAll = page.getByRole("button", {
      name: "Select all",
      exact: true,
    });
    const bar = selectAll.locator("..");
    const [dock] = await boxesOf(bar);
    expect(dock.y + dock.height).toBe(844);
    expect(dock.height).toBeLessThan(844 / 4);
    for (const button of await bar.getByRole("button").all()) {
      const [box] = await boxesOf(button);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    await selectAll.tap();
    const count = await page.locator("main a[data-row]").count();
    await expect(bar.locator("[aria-live=polite]")).toHaveText(
      `${count} selected`,
    );
    await expect(page.locator("main li[data-selected]")).toHaveCount(count);
    await page.screenshot({ path: info.outputPath("selection-390.png") });
    const more = bar.getByRole("button", { name: "More actions" });
    await more.tap();
    await page.getByRole("menuitem", { name: "Priority", exact: true }).tap();
    await expect(page.getByRole("menuitem", { name: "Urgent" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    await page.evaluate(() =>
      scrollTo(0, document.documentElement.scrollHeight),
    );
    const lastRow = page.locator("main li:has(a[data-row])").last();
    await expect(lastRow).toBeInViewport({ ratio: 1 });
    const [last, atBottom] = await boxesOf(lastRow, bar);
    expect(last.y + last.height).toBeLessThanOrEqual(atBottom.y);
  });
});
