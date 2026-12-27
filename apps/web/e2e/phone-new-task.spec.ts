import {
  createAgentRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  listTasksRoute,
  type Project,
  setProjectMemberRoute,
} from "@resolay/schema";
import { confirmConversion } from "./input-method.ts";
import { uniqueSuffix, workspaceName } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll, resizeApp } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { propertyChip } from "./property-chips.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

function suffix() {
  return uniqueSuffix().toUpperCase();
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
  await expect(page.getByRole("heading", { name: team.name })).toBeVisible();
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
    .toBeGreaterThan(singleLine.height * 2);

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

async function openNewTask(page: Page, name: string) {
  const { api } = await workspace();
  const key = `N${suffix()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: `${name} ${key}` },
  });
  const reader = await newReader(api, team);
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${team.key}`);
  await expect(page.getByRole("heading", { name: team.name })).toBeVisible();
  await page.getByRole("button", { name: "Create new task" }).click();
  const dialog = page.getByRole("dialog", { name: "New task" });
  const title = dialog.getByRole("textbox", { name: "Title" });
  await expect(title).toBeFocused();
  return { dialog, title };
}

test("text with line breaks pasted in a title goes in at the caret as one edit that can be undone, and stops at 500 characters", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const { title } = await openNewTask(page, "Paste");
  await title.fill("abc");
  await title.evaluate((field: HTMLTextAreaElement) =>
    field.setSelectionRange(1, 1),
  );
  await page.evaluate(() => navigator.clipboard.writeText("X\nY"));
  await page.keyboard.press("ControlOrMeta+V");
  await page.keyboard.type("!");
  await expect(title).toHaveValue("aX Y!bc");
  await page.keyboard.press("ControlOrMeta+Z");
  await expect(title).toHaveValue("aX Ybc");
  await page.keyboard.press("ControlOrMeta+Z");
  await expect(title).toHaveValue("abc");

  await title.fill("");
  const long = `${"a".repeat(496)}\n\n\n\n\n\n\n\n\nend`;
  await page.evaluate((text) => navigator.clipboard.writeText(text), long);
  await page.keyboard.press("ControlOrMeta+V");
  await expect(title).toHaveValue(`${"a".repeat(496)} end`);
  await title.fill("bc");
  await title.evaluate((field: HTMLTextAreaElement) =>
    field.setSelectionRange(1, 1),
  );
  await page.keyboard.press("ControlOrMeta+V");
  await expect(title).toHaveValue(`b${"a".repeat(496)} ec`);
});

test("a missing title is announced in a region that is there from the start", async ({
  page,
}) => {
  const { dialog, title } = await openNewTask(page, "Announce");
  const notice = dialog.locator('[data-field="title"] [aria-live="polite"]');
  await expect(notice).toBeAttached();
  await expect(notice).toBeEmpty();
  await title.press("Enter");
  await expect(notice).toHaveText("Enter a title.");
  await expect(title).toBeFocused();
});

test("a kept draft opens with the caret at the end of its title", async ({
  page,
}) => {
  const { dialog, title } = await openNewTask(page, "Draft");
  await title.fill("Called customer, awaiting response");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "Create new task" }).click();
  await expect(title).toBeFocused();
  await page.keyboard.type(" today");
  await expect(title).toHaveValue("Called customer, awaiting response today");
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
  await expect(page.getByRole("heading", { name: team.name })).toBeVisible();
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

  await resizeApp(page, { width: 390, height: 422 });
  await checkUsableInBand({ top: 0, bottom: 422 });

  await resizeApp(page, { width: 390, height: 844 });
  await shrinkVisualViewport(page, 20, 422);
  await checkUsableInBand({ top: 20, bottom: 442 });

  await resizeApp(page, { width: 844, height: 390 });
  await shrinkVisualViewport(page, 12, 195);
  await checkUsableInBand({ top: 12, bottom: 207 });
  await cancel.click();
  await expect(dialog).toHaveCount(0);

  await page.getByRole("button", { name: "Create team" }).click();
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
  await resizeApp(page, { width: 1280, height: 800 });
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

  const edges = ({
    x,
    y,
    width,
    height,
  }: Pick<DOMRect, "x" | "y" | "width" | "height">): Box => ({
    left: x,
    right: x + width,
    top: y,
    bottom: y + height,
  });
  const teamField = dialog.getByRole("combobox", { name: "Team" });
  const heading = dialog.getByRole("heading", {
    name: "New task",
    exact: true,
  });
  const [frame, teamRect, headingRect] = await boxesOf(
    dialog,
    teamField,
    heading,
  );
  const bounds = edges(frame);
  expect(bounds.left).toBeGreaterThanOrEqual(0);
  expect(bounds.right).toBeLessThanOrEqual(390);
  const teamBox = edges(teamRect);
  const headingBox = edges(headingRect);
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
    const [box, outer] = await boxesOf(field, dialog);
    expect(box.x).toBeGreaterThanOrEqual(outer.x);
    expect(box.x + box.width).toBeLessThanOrEqual(outer.x + outer.width);
  }

  const [dueInput, outer] = await boxesOf(
    dialog.getByLabel("Due date"),
    dialog,
  );
  expect(dueInput.x).toBeGreaterThanOrEqual(outer.x);
  expect(dueInput.x + dueInput.width).toBeLessThanOrEqual(
    outer.x + outer.width,
  );

  await scroller.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  const [, ...rects] = await boxesOf(
    dialog,
    ...fields.map(([, field]) => field),
  );
  const placed = rects.map((rect, index) => ({
    name: fields[index]?.[0],
    box: edges(rect),
  }));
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

  await page.setViewportSize({ width: 320, height: 800 });
  await expect
    .poll(() => scroller.evaluate((node) => node.clientHeight))
    .toBeGreaterThanOrEqual(256);
});

async function expectTaskHeaderAt(page: Page, team: Project, top: number) {
  const { api } = await workspace();
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: "Repaint the harbor signs",
      description: "Another sign needs paint.\n\n".repeat(60),
    },
  });
  await page.goto(`/tasks/${task.identifier}`);
  await expect(
    page.getByText("Another sign needs paint.").last(),
  ).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 600));
  const header = page.locator("[data-task-context]");
  await expect(header).toBeVisible();
  await expect.poll(async () => (await header.boundingBox())?.y).toBe(top);
  await expect(page.locator("html")).toHaveCSS(
    "scroll-padding-top",
    `${top + 32}px`,
  );
}

test("a desktop window over 768 pixels wide keeps its sidebar, an open workspace menu and the task header at the top when it gets lower than 480 pixels", async ({
  page,
}) => {
  const { api } = await workspace();
  const key = `D${suffix()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: `Desktop ${key}` },
  });
  const reader = await newReader(api, team);
  await page.setViewportSize({ width: 1200, height: 600 });
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${team.key}`);

  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(nav).toBeVisible();
  await page.getByRole("button", { name: workspaceName, exact: true }).click();
  const signOut = page.getByRole("menuitem", { name: "Sign out" });
  await expect(signOut).toBeVisible();

  await page.setViewportSize({ width: 1200, height: 440 });
  await expect.poll(() => page.evaluate(() => window.innerHeight)).toBe(440);
  await expect(signOut).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(signOut).toBeHidden();
  await expect(nav).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Open navigation" }),
  ).toHaveCount(0);
  await expectTaskHeaderAt(page, team, 0);
});

test.describe("by touch", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("a phone on its side over 768 pixels wide and under 480 pixels high keeps the navigation drawer in place of the fixed sidebar and the task header below the top bar", async ({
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
    await expect(
      drawer.getByRole("navigation", { name: "Main" }),
    ).toBeVisible();
    await drawer.getByRole("link", { name: "Inbox" }).click();
    await expect(drawer).toBeHidden();
    await expect(page).toHaveURL("/inbox");
    await expectTaskHeaderAt(page, team, 48);

    await resizeApp(page, { width: 844, height: 480 });
    await expect(trigger).toBeHidden();
    await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
    const mainOnTall = await page.getByRole("main").boundingBox();
    expect(mainOnTall?.x ?? 0).toBeGreaterThanOrEqual(200);
  });
});
