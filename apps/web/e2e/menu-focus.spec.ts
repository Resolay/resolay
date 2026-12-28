import {
  createProjectRoute,
  createTaskRoute,
  listNotificationsRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

test.use({ hasTouch: true, serviceWorkers: "block" });

type Place = {
  button: Locator;
  heading: Locator;
  field: Locator;
  clicked?: Locator;
  open: () => Promise<void>;
};

let shared: ReturnType<typeof createTeam> | undefined;

async function createTeam(more: string[] = []) {
  const { api } = await workspace();
  const key = `M${uniqueSuffix().toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `Menus ${key}` },
  });
  const reader = await newReader(api, project);
  const assign = async (title: string) => {
    const { task } = await api.request(createTaskRoute, {
      body: { projectId: project.id, title, assigneeId: reader.user.id },
    });
    return task;
  };
  const task = await assign("Order the desks");
  for (const title of more) await assign(title);
  await expect
    .poll(
      async () =>
        (await reader.api.request(listNotificationsRoute, { query: {} })).data
          .length,
      { timeout: 15_000 },
    )
    .toBe(1 + more.length);
  return { project, reader, task };
}

async function openPage(
  page: Page,
  path: (key: string, task: string) => string,
) {
  shared ??= createTeam();
  const { project, reader, task } = await shared;
  await openSignedIn(page, reader.api, path(project.key, task.identifier));
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

async function holdDeferredOutsideListener(page: Page) {
  await page.evaluate(() => {
    const browser: Window = window;
    const schedule = browser.setTimeout.bind(browser);
    browser.setTimeout = (callback, delay, ...args) => {
      if (
        typeof callback === "function" &&
        /addEventListener\(["'`]pointerdown["'`],\s*\w+\)/.test(
          callback.toString(),
        )
      )
        return 0;
      return schedule(callback, delay, ...args);
    };
  });
}

const places: Record<string, (page: Page) => Promise<Place>> = {
  "the priority menu of New task": async (page) => {
    await openPage(page, (key) => `/teams/${key}`);
    await page.keyboard.press("c");
    const dialog = page.getByRole("dialog", { name: "New task" });
    const button = dialog.getByRole("button", { name: /^Priority/ });
    return {
      button,
      heading: dialog.getByRole("heading", { name: "New task" }),
      field: dialog.getByRole("textbox", { name: "Title" }),
      clicked: button,
      open: () => button.press("Enter"),
    };
  },
  "the display menu of the Inbox": async (page) => {
    await openPage(page, () => "/inbox");
    const button = page.getByRole("button", { name: "Display options" });
    return {
      button,
      heading: page.getByRole("heading", { level: 1 }),
      field: page
        .getByRole("navigation", { name: "Inbox", exact: true })
        .getByRole("link", { name: /^Other(?: \d+ unread)?$/ }),
      open: () => button.press("Enter"),
    };
  },
  "a submenu of the filter": async (page) => {
    await openPage(page, (key) => `/teams/${key}`);
    const button = page.getByRole("button", { name: "Filter", exact: true });
    return {
      button,
      heading: page.getByRole("heading", { level: 1 }),
      field: page.getByRole("main").getByRole("checkbox").first(),
      open: async () => {
        await button.press("Enter");
        await page
          .getByRole("menuitem", { name: "Status", exact: true })
          .press("ArrowRight");
        await expect(page.getByRole("menuitemcheckbox").first()).toBeFocused();
      },
    };
  },
};

for (const [name, reach] of Object.entries(places)) {
  test(`closing ${name} never leaves the focus on the page body`, async ({
    page,
  }) => {
    const { button, heading, field, clicked = field, open } = await reach(page);
    await expect(button).toBeVisible();
    const middle = (box: Pick<DOMRect, "x" | "y" | "width" | "height">) =>
      [box.x + box.width / 2, box.y + box.height / 2] as const;
    const [title, input] = await boxesOf(heading, field);
    const headingAt = middle(title);
    const fieldAt = middle(input);
    await holdDeferredOutsideListener(page);
    for (const [way, close, focused] of [
      ["Escape", () => page.keyboard.press("Escape"), button],
      ["a click on a heading", () => page.mouse.click(...headingAt), button],
      ["a tap on a field", () => page.touchscreen.tap(...fieldAt), field],
      ["a click on a field", () => page.mouse.click(...fieldAt), clicked],
    ] as const) {
      await open();
      await expect(
        page.locator('[role^="menuitem"]:focus, [role="menu"]:focus'),
      ).toHaveCount(1);
      await expect(page.getByRole("menu").last()).toBeVisible();
      await close();
      await expect(page.getByRole("menu"), way).toHaveCount(0);
      await expect(focused, way).toBeFocused();
    }
  });
}

test("clicking outside the due date popover restores focus to its button", async ({
  page,
}) => {
  await openPage(page, (key) => `/teams/${key}`);
  const { task } = await (shared ?? createTeam());
  const selected = page.getByRole("checkbox", {
    name: `Select ${task.identifier}`,
    exact: true,
  });
  await selected.check();
  const button = page.getByRole("button", { name: "Due date", exact: true });
  const outside = await selected.boundingBox();
  if (!outside) throw new Error("The checkbox has no box");
  await holdDeferredOutsideListener(page);
  await button.press("Enter");
  const popover = page.getByRole("dialog", {
    name: "Change due date",
    exact: true,
  });
  await expect(popover.getByLabel("Due date", { exact: true })).toBeFocused();
  await page.mouse.click(
    outside.x + outside.width / 2,
    outside.y + outside.height / 2,
  );
  await expect(popover).toHaveCount(0);
  await expect(button).toBeFocused();
  await expect(selected).toBeChecked();
});

test("a newer menu keeps the focus when a due date popover is still closing", async ({
  page,
}) => {
  await page.clock.install();
  await openPage(page, (key) => `/teams/${key}`);
  const { task } = await (shared ?? createTeam());
  await page
    .getByRole("checkbox", { name: `Select ${task.identifier}`, exact: true })
    .check();
  await page
    .getByRole("button", { name: "Due date", exact: true })
    .press("Enter");
  const popover = page.getByRole("dialog", { name: "Change due date" });
  await expect(popover.getByLabel("Due date", { exact: true })).toBeFocused();

  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  const display = page.getByRole("button", { name: "Display options" });
  await display.press("Enter");
  const menu = page.getByRole("menu", { name: "Display options" });
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await page.clock.runFor(1);
  await page.clock.resume();
  await expect(display).toBeFocused();
});

test("a choice gives the focus back to the button of its menu", async ({
  page,
}) => {
  const place = places["the priority menu of New task"];
  if (!place) throw new Error("The menu is missing");
  const { button, open } = await place(page);
  await open();
  await page.getByRole("menuitem", { name: "High" }).press("Enter");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(button).toHaveAccessibleName("Priority: High");
  await expect(button).toBeFocused();
});

test("a row chosen at once after Escape keeps the focus and nothing else gets it in between", async ({
  page,
}) => {
  await openPage(page, () => "/inbox");
  const row = page
    .getByRole("list", { name: "Notifications" })
    .getByRole("link", { name: "Order the desks" });
  await expect(row).toBeVisible();
  await page.getByRole("button", { name: "Display options" }).press("Enter");
  await expect(page.getByRole("menuitemcheckbox")).toBeFocused();
  const focused = await page.evaluate<string[]>(`(async () => {
    const press = (key) =>
      document.activeElement.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    press("Escape");
    for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();
    const seen = [document.activeElement.tagName];
    addEventListener("focusin", ({ target }) => seen.push(target.tagName));
    press("j");
    for (let turn = 0; turn < 3; turn += 1)
      await new Promise((done) => setTimeout(done));
    return seen;
  })()`);
  expect(focused).toEqual(["BODY", "A"]);
  await expect(row).toBeFocused();
});

test("a command chosen in the menu of a row is sent once when J follows at once, and the row that J chose keeps the focus", async ({
  page,
}) => {
  const { reader } = await createTeam(["Paint the wall"]);
  await openSignedIn(page, reader.api, "/inbox");
  const list = page.getByRole("list", { name: "Notifications" });
  const button = list.getByRole("button", {
    name: "Actions for Order the desks",
  });
  const other = list.getByRole("link", { name: "Paint the wall" });
  await expect(other).toBeVisible();
  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") sent.push(request.url());
  });
  await button.press("Enter");
  await expect(
    page.getByRole("menuitem", { name: "Mark as read" }),
  ).toBeFocused();
  const chosen = await page.evaluate<string>(`(async () => {
    const press = (key) =>
      document.activeElement.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    press("Enter");
    for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();
    press("j");
    const { textContent } = document.activeElement;
    await new Promise((done) => setTimeout(done));
    return textContent;
  })()`);
  expect(chosen).toContain("Paint the wall");
  await expect(other).toBeFocused();
  await expect(
    list.getByRole("link", { name: "Order the desks" }),
  ).not.toHaveAccessibleName(/Unread/);
  await expect(other).toHaveAccessibleName(/Unread/);
  await button.press("Enter");
  await expect(
    page.getByRole("menuitem", { name: "Mark as unread" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(
    list.getByRole("link", { name: "Order the desks" }),
  ).toBeFocused();
  expect(sent).toHaveLength(1);
});

test("a choice that opens a dialog leaves the focus to the dialog", async ({
  page,
}) => {
  await openPage(page, (_, task) => `/tasks/${task}`);
  await page.getByRole("button", { name: "Task actions" }).press("Enter");
  await page.getByRole("menuitem", { name: "Set parent…" }).press("Enter");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("dialog").getByRole("combobox")).toBeFocused();
});

for (const way of ["click", "tap"] as const) {
  test(`Display stays open when a ${way} on it closes an open submenu of the filter`, async ({
    page,
  }) => {
    const place = places["a submenu of the filter"];
    if (!place) throw new Error("The menu is missing");
    const { open } = await place(page);
    const display = page.getByRole("button", { name: "Display options" });
    const box = await display.boundingBox();
    if (!box) throw new Error("The button has no box");
    const at = [box.x + box.width / 2, box.y + box.height / 2] as const;
    await open();
    if (way === "click") await page.mouse.click(...at);
    else await page.touchscreen.tap(...at);
    const menu = page.getByRole("menu", { name: "Display options" });
    await expect(page.getByRole("menuitem", { name: "Status" })).toHaveCount(0);
    await page.evaluate("new Promise((done) => setTimeout(done, 0))");
    await expect(menu).toBeVisible();
    await expect(display).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("ArrowDown");
    await expect(menu.locator(":focus")).toHaveCount(1);
  });
}

test("Escape from the priority and the status of a row leaves the focus on their buttons", async ({
  page,
}) => {
  await openPage(page, (key) => `/teams/${key}`);
  const { task } = await (shared ?? createTeam());
  const main = page.getByRole("main");
  const priority = main.getByRole("button", { name: /^Priority:/ });
  const status = main.getByRole("button", { name: /^Status:/ });
  const menu = page.getByRole("menu");
  await priority.press("Enter");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(priority).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(status).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu", { name: /^Status:/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(status).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(main.getByRole("link", { name: task.title })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/tasks/${task.identifier}$`));
});

test("Escape after F and Down on a fresh page focuses the filter button", async ({
  page,
}) => {
  await openPage(page, (key) => `/teams/${key}`);
  await expect(page.locator("body")).toBeFocused();
  await page.keyboard.press("f");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Filter", exact: true }),
  ).toBeFocused();
});
