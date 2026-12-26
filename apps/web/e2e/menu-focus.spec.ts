import { randomBytes } from "node:crypto";
import {
  createProjectRoute,
  createTaskRoute,
  listNotificationsRoute,
} from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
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

async function createTeam() {
  const { api } = await workspace();
  const key = `M${randomBytes(3).toString("hex").toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `Menus ${key}` },
  });
  const reader = await newReader(api, project);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Order the desks",
      assigneeId: reader.user.id,
    },
  });
  await expect
    .poll(
      async () =>
        (await reader.api.request(listNotificationsRoute, { query: {} })).data
          .length,
      { timeout: 15_000 },
    )
    .toBe(1);
  return { project, reader, task };
}

async function openPage(
  page: Page,
  path: (key: string, task: string) => string,
) {
  shared ??= createTeam();
  const { project, reader, task } = await shared;
  await signIn(page, reader.credentials);
  await page.goto(path(project.key, task.identifier));
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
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
      field: page.getByRole("link", { name: /^Other/ }),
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
          .getByRole("menuitem", { name: "Status" })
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
    const middle = async (target: Locator) => {
      const box = await target.boundingBox();
      if (!box) throw new Error("The target has no box");
      return [box.x + box.width / 2, box.y + box.height / 2] as const;
    };
    const headingAt = await middle(heading);
    const fieldAt = await middle(field);
    const touch = await page.context().newCDPSession(page);
    const slowTap = async ([x, y]: readonly [number, number]) => {
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x, y }],
      });
      await expect(page.getByRole("menu")).toHaveCount(0);
      await page.evaluate("new Promise((done) => setTimeout(done))");
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
    };
    for (const [way, close, focused] of [
      ["Escape", () => page.keyboard.press("Escape"), button],
      ["a click on a heading", () => page.mouse.click(...headingAt), button],
      ["a tap on a heading", () => page.touchscreen.tap(...headingAt), button],
      ["a slow tap on a heading", () => slowTap(headingAt), button],
      ["a tap on a field", () => page.touchscreen.tap(...fieldAt), field],
      ["a click on a field", () => page.mouse.click(...fieldAt), clicked],
    ] as const) {
      await open();
      await expect(page.getByRole("menu").first()).toBeVisible();
      await close();
      await expect(page.getByRole("menu"), way).toHaveCount(0);
      await expect(focused, way).toBeFocused();
    }
  });
}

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

test("a choice that opens a dialog leaves the focus to the dialog", async ({
  page,
}) => {
  await openPage(page, (_, task) => `/tasks/${task}`);
  await page.getByRole("button", { name: "Task actions" }).press("Enter");
  await page.getByRole("menuitem", { name: "Set parent…" }).press("Enter");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("dialog").getByRole("combobox")).toBeFocused();
});
