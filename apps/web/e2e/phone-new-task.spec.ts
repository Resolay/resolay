import { randomBytes } from "node:crypto";
import {
  createAgentRoute,
  createOutcomeRoute,
  createProjectRoute,
  listTasksRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import { confirmConversion } from "./input-method.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { propertyChip } from "./property-chips.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

function suffix() {
  return randomBytes(3).toString("hex").toUpperCase();
}

type Box = { left: number; right: number; top: number; bottom: number };

function separated(a: Box, b: Box): boolean {
  return (
    a.right <= b.left + 1 ||
    b.right <= a.left + 1 ||
    a.bottom <= b.top + 1 ||
    b.bottom <= a.top + 1
  );
}

function uncoveredInBand(
  element: Element,
  band: { top: number; bottom: number },
): string | null {
  const box = element.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return "has zero size";
  if (box.top < band.top - 1 || box.bottom > band.bottom + 1) {
    return `box ${Math.round(box.top)}..${Math.round(box.bottom)} leaves ${band.top}..${band.bottom}`;
  }
  const inset = 3;
  const points = [
    [box.left + inset, box.top + inset],
    [box.right - inset, box.top + inset],
    [box.left + inset, box.bottom - inset],
    [box.right - inset, box.bottom - inset],
    [(box.left + box.right) / 2, (box.top + box.bottom) / 2],
  ] as const;
  for (const [x, y] of points) {
    const hit = document.elementFromPoint(x, y);
    if (hit === null || !element.contains(hit)) {
      const shown = hit === null ? "nothing" : hit.tagName.toLowerCase();
      return `covered at ${Math.round(x)},${Math.round(y)} by ${shown}`;
    }
  }
  return null;
}

async function shrinkVisualViewport(page: Page, top: number, height: number) {
  await page.evaluate(
    ([nextTop, nextHeight]) => {
      const screen = window.visualViewport;
      if (screen === null) throw new Error("Missing visualViewport");
      Object.defineProperty(screen, "offsetTop", {
        value: nextTop,
        configurable: true,
      });
      Object.defineProperty(screen, "height", {
        value: nextHeight,
        configurable: true,
      });
      screen.dispatchEvent(new Event("resize"));
      screen.dispatchEvent(new Event("scroll"));
    },
    [top, height] as const,
  );
}

async function restoreVisualViewport(page: Page) {
  await page.evaluate(() => {
    const screen = window.visualViewport;
    if (screen === null) return;
    Reflect.deleteProperty(screen, "offsetTop");
    Reflect.deleteProperty(screen, "height");
    screen.dispatchEvent(new Event("resize"));
  });
}

test("the title of a new task wraps and grows, turns pasted line breaks into spaces, ignores an input method Enter, and submits on Enter and Ctrl+Enter", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const { api } = await workspace();
  const key = `T${suffix()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: `Title ${key}` },
  });
  const reader = await newReader(api, team);
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${team.key}`);
  await page.getByRole("button", { name: "Create new task" }).click();

  const dialog = page.getByRole("dialog", { name: "New task" });
  const title = dialog.getByRole("textbox", { name: "Title" });
  await expect(title).toBeFocused();
  await expect(
    dialog.getByRole("button", { name: "Create task" }),
  ).toBeEnabled();

  const singleLine = await title.boundingBox();
  if (singleLine === null) throw new Error("Title has no box");
  const dictated =
    "Verify the morning freight manifest against cold storage inventory and check every crate seal before signing the warehouse receipt";
  await title.fill(dictated);
  await expect
    .poll(() =>
      title.evaluate(
        (field) =>
          field.scrollWidth <= field.clientWidth &&
          field.scrollHeight <= field.clientHeight + 2,
      ),
    )
    .toBe(true);
  await expect
    .poll(async () => (await title.boundingBox())?.height ?? 0)
    .toBeGreaterThan(singleLine.height * 2.2);

  await title.fill("");
  await page.evaluate(() =>
    navigator.clipboard.writeText(
      "Sweep the porch\nWash the steps\r\nDry the mat",
    ),
  );
  await title.focus();
  await page.keyboard.press("ControlOrMeta+V");
  await expect(title).toHaveValue("Sweep the porch Wash the steps Dry the mat");

  await confirmConversion(title);
  await expect(dialog).toBeVisible();
  expect(
    (await api.request(listTasksRoute, { query: { project: team.key } })).data,
  ).toHaveLength(0);

  await title.press("Enter");
  await expect(dialog).toHaveCount(0);

  await page.getByRole("button", { name: "Create new task" }).click();
  await expect(title).toBeFocused();
  await expect(
    dialog.getByRole("button", { name: "Create task" }),
  ).toBeEnabled();
  await title.fill("Oil the gate latch");
  await page.keyboard.press("Control+Enter");
  await expect(dialog).toHaveCount(0);

  const { data } = await api.request(listTasksRoute, {
    query: { project: team.key, sort: "createdAt" },
  });
  expect(data.map((task) => task.title)).toEqual([
    "Sweep the porch Wash the steps Dry the mat",
    "Oil the gate latch",
  ]);
});

test("in a low window and when only the visual viewport shrinks, New task and other dialogs stay inside the visible area, keep the title whole, scroll their fields, reach their buttons, and keep their normal placement in a full window", async ({
  page,
}) => {
  const { api } = await workspace();
  const key = `L${suffix()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: `Low ${key}` },
  });
  const reader = await newReader(api, team);
  await page.setViewportSize({ width: 844, height: 195 });
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${team.key}`);
  await page.getByRole("button", { name: "Create new task" }).click();

  const dialog = page.getByRole("dialog", { name: "New task" });
  const title = dialog.getByRole("textbox", { name: "Title" });
  const description = dialog.getByRole("textbox", { name: "Description" });
  const due = dialog.getByLabel("Due date");
  const create = dialog.getByRole("button", { name: "Create task" });
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  await expect(create).toBeEnabled();

  const longTitle =
    "Inspect the north greenhouse ventilation louvers after the storm and replace every bent pin before opening the roof panels for the afternoon sun";
  await title.fill(longTitle);
  await description.click();
  await page.keyboard.type("First line\nSecond line\nThird line");

  const checkUsableInBand = async (band: { top: number; bottom: number }) => {
    await expect
      .poll(() =>
        dialog.evaluate((node, area) => {
          const box = node.getBoundingClientRect();
          return box.top >= area.top - 1 && box.bottom <= area.bottom + 1;
        }, band),
      )
      .toBe(true);
    const titleBlock = dialog.locator('[data-field="title"]');
    await titleBlock.evaluate((node) =>
      node.scrollIntoView({ block: "nearest" }),
    );
    await expect
      .poll(() => titleBlock.evaluate(uncoveredInBand, band))
      .toBeNull();
    await expect.poll(() => title.evaluate(uncoveredInBand, band)).toBeNull();
    await due.evaluate((node) => node.scrollIntoView({ block: "nearest" }));
    await expect.poll(() => due.evaluate(uncoveredInBand, band)).toBeNull();
    await expect
      .poll(() =>
        dialog.evaluate((node) =>
          [node, ...node.querySelectorAll<HTMLElement>("div")].some(
            (part) => part.scrollTop > 0,
          ),
        ),
      )
      .toBe(true);
    for (const button of [
      dialog.getByRole("button", { name: "Discard" }),
      cancel,
      create,
      dialog.getByRole("button", { name: "Create more" }),
    ]) {
      await button.evaluate((node) =>
        node.scrollIntoView({ block: "nearest" }),
      );
      await expect
        .poll(() => button.evaluate(uncoveredInBand, band))
        .toBeNull();
    }
  };

  await checkUsableInBand({ top: 0, bottom: 195 });

  await page.setViewportSize({ width: 390, height: 422 });
  await checkUsableInBand({ top: 0, bottom: 422 });

  await page.setViewportSize({ width: 390, height: 844 });
  await shrinkVisualViewport(page, 20, 422);
  await checkUsableInBand({ top: 20, bottom: 442 });

  await page.setViewportSize({ width: 844, height: 390 });
  await shrinkVisualViewport(page, 12, 195);
  await checkUsableInBand({ top: 12, bottom: 207 });
  await cancel.click();
  await expect(dialog).toHaveCount(0);

  await page.getByRole("button", { name: "Open navigation" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Create team" })
    .click();
  const teamDialog = page.getByRole("dialog", { name: "Create team" });
  const createTeam = teamDialog.getByRole("button", { name: "Create team" });
  await expect
    .poll(() =>
      teamDialog.evaluate((node) => {
        const box = node.getBoundingClientRect();
        return box.top >= 11 && box.bottom <= 208;
      }),
    )
    .toBe(true);
  await createTeam.evaluate((node) =>
    node.scrollIntoView({ block: "nearest" }),
  );
  await expect
    .poll(() => createTeam.evaluate(uncoveredInBand, { top: 12, bottom: 207 }))
    .toBeNull();
  await teamDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(teamDialog).toHaveCount(0);

  await restoreVisualViewport(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("button", { name: "Create team" }).click();
  await expect(teamDialog).toBeVisible();
  const normalForm = await teamDialog.boundingBox();
  expect(Math.round(normalForm?.y ?? 0)).toBe(120);
  expect(Math.round(normalForm?.width ?? 0)).toBe(512);
  await teamDialog.getByRole("button", { name: "Cancel" }).click();

  await page.getByRole("button", { name: "Create new task" }).click();
  await expect(dialog).toBeVisible();
  const normalCompose = await dialog.boundingBox();
  expect(Math.round(normalCompose?.y ?? 0)).toBe(80);
  expect(Math.round(normalCompose?.width ?? 0)).toBe(672);
});

test("at 200% text size and 390 pixels wide, the team, heading and every field of New task stay inside the dialog without covering each other", async ({
  page,
}) => {
  const { api } = await workspace();
  const key = `Z${suffix()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: `Platform Operations ${key}` },
  });
  const agent = await api.request(createAgentRoute, {
    body: { handle: `agent-${key.toLowerCase()}`, displayName: "Kestrel" },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
    body: { role: "member" },
  });
  await api.request(createOutcomeRoute, {
    body: { name: `Regional rollout ${key}`, leadTeamId: team.id },
  });
  const reader = await newReader(api, team);

  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${team.key}`);
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "200%";
  });
  await page.getByRole("button", { name: "Create new task" }).click();

  const dialog = page.getByRole("dialog", { name: "New task" });
  const projectField = dialog.getByRole("combobox", { name: "Project" });
  await expect(projectField).toBeEnabled();
  await expect(
    dialog.getByRole("button", { name: "Create task" }),
  ).toBeEnabled();
  await expectNoHorizontalScroll(page);

  const scroller = dialog.locator("form > div").first();
  expect(
    await scroller.evaluate(
      (element) => element.scrollWidth <= element.clientWidth,
    ),
  ).toBe(true);

  const boxOf = async (locator: Locator): Promise<Box> => {
    const box = await locator.boundingBox();
    if (box === null) throw new Error("Missing element box");
    return {
      left: box.x,
      right: box.x + box.width,
      top: box.y,
      bottom: box.y + box.height,
    };
  };

  const bounds = await boxOf(dialog);
  expect(bounds.left).toBeGreaterThanOrEqual(0);
  expect(bounds.right).toBeLessThanOrEqual(390);

  const teamField = dialog.getByRole("combobox", { name: "Team" });
  const heading = dialog.getByRole("heading", {
    name: "New task",
    exact: true,
  });
  const teamBox = await boxOf(teamField);
  const headingBox = await boxOf(heading);
  expect(teamBox.right - teamBox.left).toBeGreaterThan(120);
  for (const part of [teamBox, headingBox]) {
    expect(part.left).toBeGreaterThanOrEqual(bounds.left);
    expect(part.right).toBeLessThanOrEqual(bounds.right);
  }
  expect(separated(teamBox, headingBox)).toBe(true);

  const fields: [string, Locator][] = [
    ["Title", dialog.getByRole("textbox", { name: "Title" })],
    ["Description", dialog.locator('[data-field="description"]')],
    ["Status", propertyChip(dialog, "Status")],
    ["Priority", propertyChip(dialog, "Priority")],
    ["Assignee", propertyChip(dialog, "Assignee")],
    ["Delegate", dialog.getByRole("combobox", { name: "Delegate" })],
    ["Labels", dialog.getByRole("button", { name: "Labels", exact: true })],
    ["Due date", dialog.locator('[data-field="dueOn"]')],
    ["Project", projectField],
  ];

  for (const [, field] of fields) {
    await field.evaluate((node) => node.scrollIntoView({ block: "nearest" }));
    const box = await boxOf(field);
    expect(box.left).toBeGreaterThanOrEqual(bounds.left);
    expect(box.right).toBeLessThanOrEqual(bounds.right);
  }

  const dueInput = await boxOf(dialog.getByLabel("Due date"));
  expect(dueInput.left).toBeGreaterThanOrEqual(bounds.left);
  expect(dueInput.right).toBeLessThanOrEqual(bounds.right);

  await scroller.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  const placed = await Promise.all(
    fields.map(async ([name, field]) => ({ name, box: await boxOf(field) })),
  );
  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      const first = placed[i];
      const second = placed[j];
      if (first && second) {
        expect(
          separated(first.box, second.box),
          `${first.name} and ${second.name} do not cover each other`,
        ).toBe(true);
      }
    }
  }
});

test("a phone on its side over 768 pixels wide and under 480 pixels high keeps the navigation drawer in place of the fixed sidebar", async ({
  page,
}) => {
  const { api } = await workspace();
  const key = `S${suffix()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: `Sideways ${key}` },
  });
  const reader = await newReader(api, team);
  await page.setViewportSize({ width: 844, height: 390 });
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${team.key}`);

  const trigger = page.getByRole("button", { name: "Open navigation" });
  await expect(trigger).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Main" })).toBeHidden();
  await expectNoHorizontalScroll(page);
  const mainAtLandscape = await page.getByRole("main").boundingBox();
  expect(mainAtLandscape?.x).toBe(0);
  expect(mainAtLandscape?.width).toBe(844);

  await trigger.click();
  const drawer = page.getByRole("dialog");
  await expect(drawer.getByRole("navigation", { name: "Main" })).toBeVisible();
  await drawer.getByRole("link", { name: "Inbox" }).click();
  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL("/inbox");

  await page.setViewportSize({ width: 844, height: 480 });
  await expect(trigger).toBeHidden();
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  const mainOnTall = await page.getByRole("main").boundingBox();
  expect(mainOnTall?.x ?? 0).toBeGreaterThanOrEqual(200);
});
