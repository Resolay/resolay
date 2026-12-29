import {
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

function suffix() {
  return uniqueSuffix().toUpperCase();
}

const germanWorkspace = "Kundenbetreuungsabteilung Südwest";
const japaneseTitle =
  "請求書の確認と月次集計レポートの作成および担当者への共有作業を今週中に完了する";

async function withWorkspaceName(page: Page, name: string) {
  await page.route("**/api/v1/instance", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as Record<string, unknown>;
    await route.fulfill({
      response,
      json: { ...body, workspaceName: name },
    });
  });
}

async function placeholderFits(input: Locator): Promise<boolean> {
  return input.evaluate((element) => {
    if (!(element instanceof HTMLInputElement)) return false;
    const style = getComputedStyle(element);
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) return false;
    context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const innerWidth =
      element.clientWidth -
      Number.parseFloat(style.paddingLeft) -
      Number.parseFloat(style.paddingRight);
    return context.measureText(element.placeholder).width <= innerWidth;
  });
}

async function visibleShortcutHints(dialog: Locator): Promise<number> {
  return dialog.locator("kbd").evaluateAll(
    (elements) =>
      elements.filter((element) => {
        const style = getComputedStyle(element);
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          element.getBoundingClientRect().width > 0
        );
      }).length,
  );
}

async function expectShortcutsInsideDialog(dialog: Locator) {
  const clipped = await dialog.evaluate((root) => {
    const outer = root.getBoundingClientRect();
    return [...root.querySelectorAll("kbd")].filter((kbd) => {
      const box = kbd.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return false;
      return (
        box.right > outer.right + 0.5 ||
        box.left < outer.left - 0.5 ||
        kbd.scrollWidth > kbd.clientWidth + 0.5
      );
    }).length;
  });
  expect(clipped).toBe(0);
}

test.describe("by touch", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("at 390 px with touch, the command menu fits its placeholder, keeps key hints hidden after typing, and keeps long results readable", async ({
    page,
  }) => {
    const { api } = await workspace();
    const key = `C${suffix()}`;
    const team = await api.request(createProjectRoute, {
      body: { key, name: `Telefon ${key}` },
    });
    const reader = await newReader(api, team);
    const { task } = await api.request(createTaskRoute, {
      body: { projectId: team.id, title: japaneseTitle },
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await openSignedIn(page, reader.api, `/teams/${team.key}`);
    await expect(page.getByRole("heading", { name: team.name })).toBeVisible();

    await page.getByRole("button", { name: "Command menu" }).click();
    const dialog = page.getByRole("dialog", { name: "Command menu" });
    const combobox = dialog.getByRole("combobox");
    await expect(combobox).toBeVisible();
    await expect(combobox).toHaveAttribute(
      "placeholder",
      "Search commands or tasks…",
    );
    expect(await placeholderFits(combobox)).toBe(true);
    expect(await visibleShortcutHints(dialog)).toBe(0);
    await expectNoHorizontalScroll(page);

    await combobox.fill(task.identifier);
    const option = dialog.getByRole("option", {
      name: new RegExp(task.identifier),
    });
    await expect(option).toBeVisible();
    const identifier = option.getByText(task.identifier, { exact: true });
    const title = option.locator("bdi");
    const [dialogBox, idBox, titleBox] = await boxesOf(
      dialog,
      identifier,
      title,
    );
    expect(idBox.x + idBox.width).toBeLessThanOrEqual(
      dialogBox.x + dialogBox.width,
    );
    expect(titleBox.width).toBeGreaterThan(40);
    expect(titleBox.x + titleBox.width).toBeLessThanOrEqual(
      dialogBox.x + dialogBox.width + 0.5,
    );
    expect(
      await dialog
        .getByRole("listbox")
        .evaluate((list) => list.scrollWidth <= list.clientWidth),
    ).toBe(true);

    await combobox.fill("");
    await combobox.pressSequentially("create");
    expect(await visibleShortcutHints(dialog)).toBe(0);
  });

  test("at 390 px with touch, status, priority and assignee under the title are 44 px buttons in at most two rows that open their menus and return focus", async ({
    page,
  }) => {
    const { api } = await workspace();
    const key = `T${suffix()}`;
    const team = await api.request(createProjectRoute, {
      body: { key, name: `Task ${key}` },
    });
    const reader = await newReader(api, team, "Ada Lovelace");
    const { task } = await api.request(createTaskRoute, {
      body: { projectId: team.id, title: "Check the harbor lantern" },
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

    const status = page.getByRole("button", { name: /^Status: / });
    const priority = page.getByRole("button", { name: /^Priority: / });
    const assignee = page.getByRole("button", { name: /^Assignee: / });
    const title = page.getByRole("heading", { level: 1 });
    const description = page.getByRole("region", { name: "Description" });

    for (const button of [status, priority, assignee]) {
      await expect(button).toBeVisible();
    }

    const [titleBox, descBox, statusBox, priorityBox, assigneeBox] =
      await boxesOf(title, description, status, priority, assignee);
    for (const box of [statusBox, priorityBox, assigneeBox]) {
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height - 1);
      expect(box.y + box.height).toBeLessThanOrEqual(descBox.y + 1);
    }

    const rowTops: number[] = [];
    for (const box of [statusBox, priorityBox, assigneeBox]) {
      if (!rowTops.some((top) => Math.abs(top - box.y) < 4))
        rowTops.push(box.y);
    }
    expect(rowTops.length).toBeLessThanOrEqual(2);

    await expect(status).toHaveAccessibleName("Status: Backlog");
    await status.click();
    await page.getByRole("menuitem", { name: "Todo", exact: true }).click();
    await expect(status).toHaveAccessibleName("Status: Todo");
    await expect(status).toBeFocused();

    await expect(priority).toHaveAccessibleName("Priority: No priority");
    await priority.click();
    await page.getByRole("menuitem", { name: "High", exact: true }).click();
    await expect(priority).toHaveAccessibleName("Priority: High");
    await expect(priority).toBeFocused();

    await expect(assignee).toHaveAccessibleName("Assignee: Unassigned");
    await assignee.click();
    await page
      .getByRole("menuitem", { name: reader.user.displayName, exact: true })
      .click();
    await expect(assignee).toHaveAccessibleName(
      `Assignee: ${reader.user.displayName}`,
    );
    await expect(assignee).toBeFocused();

    await expect
      .poll(async () =>
        api.request(getTaskRoute, { params: { ref: task.identifier } }),
      )
      .toMatchObject({
        priority: 2,
        assigneeId: reader.user.id,
      });

    await expectNoHorizontalScroll(page);
  });

  test("at 360 px and at 768 px with touch, a German-length workspace name and a Japanese title do not overflow on the task page or in the command menu", async ({
    page,
  }) => {
    const { api } = await workspace();
    const key = `G${suffix()}`;
    const team = await api.request(createProjectRoute, {
      body: { key, name: `Qualitätssicherung ${key}` },
    });
    const reader = await newReader(api, team, "Maximilian Schröder");
    const { task } = await api.request(createTaskRoute, {
      body: {
        projectId: team.id,
        title: japaneseTitle,
        assigneeId: reader.user.id,
      },
    });

    await withWorkspaceName(page, germanWorkspace);
    await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

    for (const viewport of [
      { width: 360, height: 800 },
      { width: 768, height: 1024 },
    ]) {
      await page.setViewportSize(viewport);
      await expectNoHorizontalScroll(page);

      const status = page.getByRole("button", { name: /^Status: / });
      const priority = page.getByRole("button", { name: /^Priority: / });
      const assignee = page.getByRole("button", { name: /^Assignee: / });
      for (const button of [status, priority, assignee]) {
        const [box] = await boxesOf(button);
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 0.5);
      }

      await page.getByRole("button", { name: "Command menu" }).click();
      const dialog = page.getByRole("dialog", { name: "Command menu" });
      const combobox = dialog.getByRole("combobox");
      await expect(combobox).toBeVisible();
      expect(await placeholderFits(combobox)).toBe(true);
      await expectNoHorizontalScroll(page);

      await combobox.fill(task.identifier);
      const option = dialog.getByRole("option", {
        name: new RegExp(task.identifier),
      });
      await expect(option).toBeVisible();
      expect(
        await dialog
          .getByRole("listbox")
          .evaluate((list) => list.scrollWidth <= list.clientWidth),
      ).toBe(true);
      const [dialogBox] = await boxesOf(dialog);
      expect(dialogBox.x).toBeGreaterThanOrEqual(0);
      expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(
        viewport.width + 0.5,
      );

      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    }
  });
});

test("without touch, the command menu shows shortcut hints inside the dialog", async ({
  page,
}) => {
  const { api } = await workspace();
  const key = `D${suffix()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: `Desktop ${key}` },
  });
  const reader = await newReader(api, team);
  await openSignedIn(page, reader.api, `/teams/${team.key}`);
  await page.getByRole("button", { name: "Command menu" }).click();
  const dialog = page.getByRole("dialog", { name: "Command menu" });
  await expect(dialog).toBeVisible();
  expect(await visibleShortcutHints(dialog)).toBeGreaterThan(0);
  await expectShortcutsInsideDialog(dialog);
});
