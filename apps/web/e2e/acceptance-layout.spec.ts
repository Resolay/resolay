import {
  archiveOutcomeRoute,
  createCommentRoute,
  createOutcomeRoute,
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  getProjectRoute,
  listNotificationsRoute,
  type Notification,
  setProjectMemberRoute,
  updateNotificationRoute,
} from "@resolay/schema";
import { controlHits, smallestHitArea } from "./acceptance/hit-area.ts";
import { dateFieldStops } from "./acceptance/keyboard.ts";
import {
  appliesTo,
  openPageAs,
  screens,
  showScreen,
  sizes,
  zoomedWindows,
} from "./acceptance/screens.ts";
import {
  personas,
  seedAcceptanceWorld,
  type World,
} from "./acceptance/world.ts";
import { signedInApi } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { passphrases } from "./passphrases.ts";
import { joinByInvite, newReader, workspace } from "./people.ts";
import { propertyChip } from "./property-chips.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

let world: World;
test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  world = await seedAcceptanceWorld(browser);
});

function screen(id: string) {
  const found = screens.find((item) => item.id === id);
  if (found === undefined) throw new Error(`Missing screen ${id}`);
  return found;
}

for (const size of sizes) {
  test(`key fields and actions remain visible without overlap at ${size.id}`, async ({
    browser,
  }) => {
    await showScreen(
      browser,
      { ...size, colorScheme: "light" },
      screen("settings-api-keys"),
      world,
      async (page) => {
        const table = page.getByRole("table");
        await expect(async () => {
          expect(
            await table.evaluate((element) => {
              const container = element.parentElement;
              return (
                container !== null &&
                container.scrollWidth <= container.clientWidth
              );
            }),
          ).toBe(true);
          const cells = table.locator("tbody tr").first().locator("td");
          const boxes = await cells.evaluateAll((elements) =>
            elements.map((element) => {
              const box = element.getBoundingClientRect();
              return {
                left: box.left,
                right: box.right,
                top: box.top,
                bottom: box.bottom,
              };
            }),
          );
          expect(boxes).toHaveLength(7);
          for (const box of boxes) {
            expect(box.left).toBeGreaterThanOrEqual(0);
            expect(box.right).toBeLessThanOrEqual(size.viewport.width);
          }
          const action = boxes.at(-1);
          if (action === undefined) throw new Error("Missing action cell");
          for (const box of boxes.slice(0, -1)) {
            expect(
              box.right <= action.left ||
                box.bottom <= action.top ||
                box.top >= action.bottom,
            ).toBe(true);
          }
        }).toPass();
        const row = table.locator("tbody tr").first();
        const keyName = (await row.locator("td").first().textContent())?.trim();
        const revoke = row
          .locator("td")
          .last()
          .getByRole("button", { name: `Revoke ${keyName}`, exact: true });
        await expect(revoke).toBeVisible();
        await expect(revoke).toBeEnabled();
      },
    );
  });
}

test("display menu stays inside the viewport and scrolls to its actions", async ({
  browser,
}) => {
  await showScreen(
    browser,
    {
      viewport: { width: 720, height: 450 },
      deviceScaleFactor: 2,
      colorScheme: "light",
    },
    screen("project-display-menu"),
    world,
    async (page) => {
      const menu = page.getByRole("menu", { name: "Display options" });
      await expect
        .poll(async () => {
          const box = await menu.boundingBox();
          return box === null ? Number.POSITIVE_INFINITY : box.y + box.height;
        })
        .toBeLessThanOrEqual(450);
      await menu.getByRole("menuitem", { name: "Set as default" }).focus();
      await expect(
        menu.getByRole("menuitem", { name: "Set as default" }),
      ).toBeInViewport();
    },
  );
});

test("at 200% zoom of a 1440x900 window a status menu longer than the window stays inside it, and End reaches the last status, which shows whole and Enter sets", async ({
  browser,
}) => {
  const { api } = await workspace();
  const key = `M${uniqueSuffix().toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `Long menus ${key}` },
  });
  const last = "Review round 24";
  for (let round = 1; round <= 24; round++) {
    await api.request(createStatusRoute, {
      params: { key },
      body: {
        name: `Review round ${round}`,
        type: "started",
        color: "#5e6ad2",
      },
    });
  }
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Walk the review rounds" },
  });
  const member = await newReader(api, project);
  const { context, page } = await openPageAs(
    browser,
    { ...zoomedWindows["1440x900"], colorScheme: "light" },
    member.credentials,
  );
  try {
    await page.goto(`/tasks/${task.identifier}`);
    await expect(
      page.getByRole("heading", { level: 1, name: "Walk the review rounds" }),
    ).toBeVisible();
    await page.keyboard.press("Control+k");
    const commands = page.getByRole("dialog", { name: "Command menu" });
    await commands.getByRole("combobox").fill("status");
    const command = commands.getByRole("option", { selected: true });
    await expect(command).toHaveAccessibleName("Change status…");
    await expect(command).toHaveAccessibleDescription("S");
    await page.keyboard.press("Enter");
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await expect
      .poll(() =>
        menu.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return {
            scrolls: element.scrollHeight > element.clientHeight,
            inside: box.top >= 0 && box.bottom <= window.innerHeight,
          };
        }),
      )
      .toEqual({ scrolls: true, inside: true });
    await page.keyboard.press("End");
    const lastStatus = menu.getByRole("menuitem", { name: last });
    await expect(lastStatus).toBeFocused();
    await expect(lastStatus).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Enter");
    await expect(menu).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: `Status: ${last}` }),
    ).toBeAttached();
  } finally {
    await context.close();
  }
});

function titleAndUsableWidth(title: Element) {
  let row = title.parentElement;
  while (row !== null && getComputedStyle(row).paddingLeft === "0px") {
    row = row.parentElement;
  }
  if (row === null) throw new Error("The title sits in a padded row");
  const style = getComputedStyle(row);
  const rowBox = row.getBoundingClientRect();
  const contentLeft =
    rowBox.left + row.clientLeft + Number.parseFloat(style.paddingLeft);
  const contentRight =
    rowBox.left +
    row.clientLeft +
    row.clientWidth -
    Number.parseFloat(style.paddingRight);
  const box = title.getBoundingClientRect();
  const beforeOnItsLine = [...row.children]
    .filter((child) => !child.contains(title))
    .map((child) => child.getBoundingClientRect())
    .filter(
      (other) =>
        other.width > 0 &&
        other.top < box.bottom &&
        box.top < other.bottom &&
        other.right <= box.left + 1,
    );
  const gap = Number.parseFloat(style.columnGap) || 0;
  return {
    title: { left: box.left, right: box.right },
    usable: {
      left:
        beforeOnItsLine.length === 0
          ? contentLeft
          : Math.max(...beforeOnItsLine.map((other) => other.right)) + gap,
      right: contentRight,
    },
    fits: title.scrollWidth <= title.clientWidth,
  };
}

for (const [id, title] of [
  ["project-list", "Compress the hero images"],
  ["my-tasks-created", "Compress the hero images"],
  ["inbox", "Draft the accessibility statement"],
] as const) {
  test(`narrow ${id} titles use the full row width`, async ({ browser }) => {
    await showScreen(
      browser,
      {
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 1,
        colorScheme: "light",
      },
      screen(id),
      world,
      async (page) => {
        const text = page.getByText(title, { exact: true }).first();
        await expect(text).toBeVisible();
        await expect(async () => {
          const measured = await text.evaluate(titleAndUsableWidth);
          expect(measured.fits, "the title fits its box").toBe(true);
          expect(
            Math.abs(measured.title.left - measured.usable.left),
            `the title starts where the row's usable width starts: ${JSON.stringify(measured)}`,
          ).toBeLessThanOrEqual(1);
          expect(
            Math.abs(measured.title.right - measured.usable.right),
            `the title ends where the row's usable width ends: ${JSON.stringify(measured)}`,
          ).toBeLessThanOrEqual(1);
        }).toPass();
      },
    );
  });
}

type Placed = {
  label: string;
  top: number;
  bottom: number;
  left: number;
  right: number;
};

function outOfReadingOrder(placed: readonly Placed[]): string[] {
  return placed.slice(1).flatMap((next, index) => {
    const previous = placed[index];
    if (previous === undefined) return [];
    const sameLine = next.top < previous.bottom && previous.top < next.bottom;
    const follows = sameLine
      ? next.left >= previous.right - 1
      : next.top >= previous.bottom - 1;
    return follows ? [] : [`${next.label} shows before ${previous.label}`];
  });
}

const narrow = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 1,
  colorScheme: "light",
} as const;

test("at 390 pixels Tab visits a task row's checkbox, priority, status and title in the order they show", async ({
  browser,
}) => {
  await showScreen(
    browser,
    narrow,
    screen("project-list"),
    world,
    async (page) => {
      const firstRow = page
        .getByRole("main")
        .getByRole("listitem")
        .filter({ has: page.locator("a[data-row]") })
        .first();
      const link = firstRow.locator("a[data-row]");
      await page.keyboard.press("j");
      await expect(link).toBeFocused();
      const focusInRow = () =>
        firstRow.evaluate((row) => row.contains(document.activeElement));
      for (let press = 0; press < 8 && (await focusInRow()); press++) {
        await page.keyboard.press("Shift+Tab");
      }
      await page.keyboard.press("Tab");
      const stops: Placed[] = [];
      for (let press = 0; press < 8 && (await focusInRow()); press++) {
        stops.push(
          await page.evaluate(() => {
            const focused = document.activeElement;
            if (focused === null) throw new Error("Something has focus");
            const box = focused.getBoundingClientRect();
            return {
              label:
                focused.getAttribute("aria-label") ??
                focused.textContent?.trim() ??
                "",
              top: box.top,
              bottom: box.bottom,
              left: box.left,
              right: box.right,
            };
          }),
        );
        await page.keyboard.press("Tab");
      }
      expect(stops.map(({ label }) => label)).toEqual([
        expect.stringMatching(/^Select /),
        expect.stringMatching(/^Priority: /),
        expect.stringMatching(/^Status: /),
        ((await link.textContent()) ?? "").trim(),
      ]);
      expect(outOfReadingOrder(stops)).toEqual([]);
    },
  );
});

test("at 390 pixels the first team task starts higher and Team settings is reachable by keyboard", async ({
  browser,
}) => {
  await showScreen(
    browser,
    {
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 1,
      colorScheme: "light",
    },
    screen("project-list"),
    world,
    async (page) => {
      const first = page.locator("main a[data-row]").first();
      await expect(first).toBeVisible();
      expect((await first.boundingBox())?.y).toBeLessThan(270);
      await page.getByRole("link", { name: "Views", exact: true }).focus();
      await page.keyboard.press("Tab");
      const actions = page.getByRole("button", { name: / page actions$/ });
      await expect(actions).toBeFocused();
      const trigger = await actions.boundingBox();
      expect(trigger?.width).toBeGreaterThanOrEqual(24);
      expect(trigger?.height).toBeGreaterThanOrEqual(24);
      await page.keyboard.press("Enter");
      await page.keyboard.press("ArrowDown");
      const settings = page.getByRole("menuitem", { name: "Team settings" });
      await expect(settings).toBeFocused();
      const item = await settings.boundingBox();
      expect(item?.width).toBeGreaterThanOrEqual(24);
      expect(item?.height).toBeGreaterThanOrEqual(24);
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/\/teams\/[^/]+\/settings\/general$/);
    },
  );
});

const myTasksLinks = ["Assigned", "Created", "Subscribed", "Activity"];
const teamTabs = ["All", "Active", "Backlog", "Views", "Members"];
const teamPages = [
  "Team settings",
  "Projects",
  expect.stringMatching(/ page actions$/),
];
const teamLinks = [...teamTabs, ...teamPages];
const phoneTeamLinks = [...teamTabs.slice(0, -1), teamPages[2]];

for (const width of [1440, 768, 390]) {
  test(`at ${width} pixels the Inbox, My tasks and a team share one header: the same edges and heading, the controls at the right end, New task last, Tab in reading order, and no sideways scrolling`, async ({
    browser,
  }) => {
    const headings: unknown[] = [];
    for (const [id, controls, links] of [
      [
        "inbox",
        ["Display options", "Inbox actions"],
        [expect.stringMatching(/^Priority/), expect.stringMatching(/^Other/)],
      ],
      ["my-tasks-assigned", ["Filter", "Display options"], myTasksLinks],
      ["my-tasks-activity", ["Filter", "Display options"], myTasksLinks],
      [
        "project-list",
        [
          "Add to favorites",
          "List",
          "Board",
          "Timeline",
          "Filter",
          "Display options",
        ],
        width < 768 ? phoneTeamLinks : teamLinks,
      ],
      [
        "project-board",
        [
          "Add to favorites",
          "List",
          "Board",
          "Timeline",
          "Filter",
          "Display options",
        ],
        width < 768 ? phoneTeamLinks : teamLinks,
      ],
    ] as const) {
      await showScreen(
        browser,
        {
          viewport: { width, height: 900 },
          deviceScaleFactor: 1,
          colorScheme: "light",
        },
        screen(id),
        world,
        async (page) => {
          await expectNoHorizontalScroll(page);
          const heading = page.getByRole("heading", { level: 1 });
          const header = page.locator("header").filter({ has: heading });
          await expect(
            header.getByRole("button", { name: "Display options" }),
          ).toBeVisible();
          const row = await heading.evaluate((element) => {
            const style = getComputedStyle(element);
            const box = element.getBoundingClientRect();
            const main = element.closest("main")?.getBoundingClientRect();
            const header = element.closest("header")?.getBoundingClientRect();
            if (main === undefined || header === undefined) {
              throw new Error("The heading sits in the page's header");
            }
            element.tabIndex = -1;
            element.focus();
            return {
              heading: {
                fontSize: style.fontSize,
                fontWeight: style.fontWeight,
                height: box.height,
                top: box.top - main.top,
                headerLeft: header.left,
                headerRight: header.right,
              },
              middle: (box.top + box.bottom) / 2,
            };
          });
          headings.push(row.heading);

          const stops: Placed[] = [];
          for (const _ of [...controls, "New task", ...links]) {
            await page.keyboard.press("Tab");
            stops.push(
              await header.locator(":focus").evaluate((focused) => {
                const { top, bottom, left, right } =
                  focused.getBoundingClientRect();
                return {
                  label:
                    focused.getAttribute("aria-label") ??
                    focused.textContent ??
                    "",
                  top,
                  bottom,
                  left,
                  right,
                };
              }),
            );
          }
          expect(stops.map(({ label }) => label)).toEqual([
            ...controls,
            "New task",
            ...links,
          ]);
          expect(outOfReadingOrder(stops)).toEqual([]);
          const inRow = stops.slice(0, controls.length + 1);
          expect(row.heading.headerRight - (inRow.at(-1)?.right ?? 0)).toBe(8);
          if (width >= 768 || !id.startsWith("project-")) {
            for (const { label, top, bottom } of inRow) {
              expect(
                Math.abs((top + bottom) / 2 - row.middle),
                `${label} shares the row of the ${id} heading`,
              ).toBeLessThanOrEqual(1);
            }
          }
          if (id.startsWith("project-")) {
            const inLinks = stops.slice(-links.length);
            const inRows = [...new Set(inLinks.map(({ top }) => top))].map(
              (row) => inLinks.filter(({ top }) => top === row),
            );
            expect(
              inRows.map((links) => links.map(({ label }) => label)),
            ).toEqual([links]);
            const gaps = inRows.flatMap((links) =>
              links
                .slice(1)
                .map(({ left }, index) => left - (links[index]?.right ?? 0)),
            );
            if (width >= 768) {
              const [between = 0] = gaps.splice(teamTabs.length - 1, 1);
              expect(between).toBeGreaterThanOrEqual(12);
            }
            expect(gaps).toEqual(gaps.map(() => 4));
          }
        },
      );
    }
    expect(headings).toEqual(headings.map(() => headings[0]));
  });
}

for (const width of [1440, 390]) {
  test(`at ${width} pixels the icons of Inbox and My tasks line up with the team tiles in the navigation, and so do the names`, async ({
    browser,
  }) => {
    await showScreen(
      browser,
      { ...narrow, viewport: { width, height: 844 } },
      screen("inbox"),
      world,
      async (page) => {
        if (width < 768) {
          await page.getByRole("button", { name: "Open navigation" }).click();
        }
        const nav = page.getByRole("navigation", { name: "Main" });
        const links = nav
          .getByRole("link", { name: /^Inbox/ })
          .or(nav.getByRole("link", { name: "My tasks", exact: true }))
          .or(nav.getByRole("link", { name: world.project.name, exact: true }));
        await expect(links).toHaveCount(3);
        const placed = await links.evaluateAll((elements) =>
          elements.map((link) => {
            const icon = link.firstElementChild;
            if (icon === null) throw new Error("The link has an icon");
            const { left, right } = icon.getBoundingClientRect();
            const words = document.createRange();
            words.setStartAfter(icon);
            words.setEndAfter(link.childNodes[1] ?? icon);
            return {
              center: (left + right) / 2,
              name: words.getBoundingClientRect().left,
            };
          }),
        );
        expect(placed).toHaveLength(3);
        expect(placed).toEqual(placed.map(() => placed[0]));
      },
    );
  });
}

test("at 390 pixels an Inbox notification's link reads its title, activity, identifier and date in the order they show", async ({
  browser,
}) => {
  await showScreen(browser, narrow, screen("inbox"), world, async (page) => {
    const link = page
      .getByRole("list", { name: "Notifications" })
      .getByRole("link")
      .first();
    await expect(async () => {
      const pieces = await link.evaluate((element) => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        const placed = [];
        for (
          let node = walker.nextNode();
          node !== null;
          node = walker.nextNode()
        ) {
          const text = node.textContent?.trim() ?? "";
          const range = document.createRange();
          range.selectNodeContents(node);
          const box = range.getClientRects()[0];
          if (text === "" || box === undefined || box.width <= 1) continue;
          placed.push({
            label: text,
            top: box.top,
            bottom: box.bottom,
            left: box.left,
            right: box.right,
          });
        }
        return placed;
      });
      expect(pieces.length).toBeGreaterThanOrEqual(4);
      expect(outOfReadingOrder(pieces)).toEqual([]);
    }).toPass();
  });
});

type TextBox = { label: string; node: number } & Box;

type Box = { left: number; right: number; top: number; bottom: number };

function shownTextBoxes(row: Element): { row: Box; texts: TextBox[] } {
  const visibleOf = (box: Box, from: Element | null): Box => {
    const visible = { ...box };
    for (
      let clipper = from;
      clipper !== null && clipper !== row.parentElement;
      clipper = clipper.parentElement
    ) {
      const style = getComputedStyle(clipper);
      const clip = clipper.getBoundingClientRect();
      if (style.overflowX !== "visible") {
        visible.left = Math.max(visible.left, clip.left);
        visible.right = Math.min(visible.right, clip.right);
      }
      if (style.overflowY !== "visible") {
        visible.top = Math.max(visible.top, clip.top);
        visible.bottom = Math.min(visible.bottom, clip.bottom);
      }
    }
    return visible;
  };
  const texts: TextBox[] = [];
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  let index = 0;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const label = node.textContent?.trim() ?? "";
    index++;
    if (label === "") continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const line of range.getClientRects()) {
      const shown = visibleOf(
        {
          left: line.left,
          right: line.right,
          top: line.top,
          bottom: line.bottom,
        },
        node.parentElement,
      );
      if (shown.right - shown.left > 1 && shown.bottom - shown.top > 1) {
        texts.push({ label, node: index, ...shown });
      }
    }
  }
  const { left, right, top, bottom } = row.getBoundingClientRect();
  return { row: { left, right, top, bottom }, texts };
}

function overlapsAndSpills({ row, texts }: ReturnType<typeof shownTextBoxes>) {
  const tolerance = 1;
  const spills = texts
    .filter(
      (text) =>
        text.left < row.left - tolerance ||
        text.right > row.right + tolerance ||
        text.top < row.top - tolerance ||
        text.bottom > row.bottom + tolerance,
    )
    .map((text) => `${text.label} leaves the row`);
  const overlaps = texts.flatMap((text, index) =>
    texts
      .slice(index + 1)
      .filter(
        (other) =>
          other.node !== text.node &&
          Math.min(text.right, other.right) - Math.max(text.left, other.left) >
            tolerance &&
          Math.min(text.bottom, other.bottom) - Math.max(text.top, other.top) >
            tolerance,
      )
      .map((other) => `${text.label} overlaps ${other.label}`),
  );
  return [...spills, ...overlaps];
}

for (const width of [768, 1440, 390]) {
  test(`at ${width} pixels wide with Show snoozed on, a snoozed Inbox notification of a long comment that mentions you shows its title, activity, snooze date, identifier and date without any text overlapping another or leaving the row`, async ({
    browser,
  }) => {
    const { api, project } = await workspace();
    const member = await newReader(api, project);
    const suffix = uniqueSuffix();
    const commenter = {
      displayName: `Maximiliana Fairweather-Montgomery ${suffix}`,
      handle: `maximiliana-${suffix}`,
      email: `maximiliana-${suffix}@example.test`,
      password: passphrases.reader,
      role: "member",
    } as const;
    const commenterId = (await joinByInvite(api, commenter)).id;
    await api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId: commenterId },
      body: { role: "member" },
    });
    const title = `Move every product image to the new CDN before the cutover ${suffix}`;
    const { task } = await api.request(createTaskRoute, {
      body: { projectId: project.id, title },
    });
    await (await signedInApi(commenter)).request(createCommentRoute, {
      params: { ref: task.identifier },
      body: {
        body: `@${member.user.handle} could you check whether the hero images on the pricing, checkout and onboarding pages still load from the old bucket before the cutover on Friday morning?`,
      },
    });
    let mention: Notification | undefined;
    await expect
      .poll(
        async () => {
          mention = (
            await member.api.requestAll(listNotificationsRoute, {
              query: { limit: 200 },
            })
          ).find((item) => item.task.identifier === task.identifier);
          return mention?.comment?.excerpt ?? null;
        },
        { timeout: 15_000 },
      )
      .not.toBeNull();
    if (mention === undefined) throw new Error("The mention is in the Inbox");
    const snoozed = await member.api.request(updateNotificationRoute, {
      params: { id: mention.id },
      body: {
        snoozedUntilAt: new Date(
          Date.now() + 3 * 24 * 60 * 60 * 1000,
        ).toISOString(),
      },
    });
    if (snoozed.snoozedUntilAt === null) {
      throw new Error("The mention is snoozed");
    }

    const { context, page } = await openPageAs(
      browser,
      {
        viewport: { width, height: 900 },
        deviceScaleFactor: 1,
        colorScheme: "light",
      },
      member.credentials,
    );
    try {
      await page.goto("/inbox");
      const list = page.getByRole("list", { name: "Notifications" });
      const row = list.getByRole("link", { name: title });
      await expect(
        page.getByRole("heading", { name: "Inbox", level: 1 }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Display options" }).click();
      await page
        .getByRole("menuitemcheckbox", { name: "Show snoozed" })
        .click();
      await page.keyboard.press("Escape");
      await expect(row).toBeVisible();
      await expect(row).toContainText(commenter.displayName);
      await expect(row).toContainText("Snoozed until");
      await expect(row).toContainText(task.identifier);
      await page.evaluate("document.fonts.ready.then(() => true)");
      await expect(async () => {
        const times: string[] = [];
        for (const [name, at] of [
          ["the time of the mention", snoozed.createdAt],
          ["the time the snooze ends", snoozed.snoozedUntilAt],
        ]) {
          const time = row.locator(`time[datetime="${at}"]`);
          await expect(time, `the row shows ${name}`).toBeVisible();
          times.push(
            await time.evaluate(
              (shown) =>
                (shown.querySelector("[aria-hidden]") ?? shown).textContent ??
                "",
            ),
          );
        }
        const shown = await row.evaluate(shownTextBoxes);
        expect(
          shown.texts.map(({ label }) => label),
          "the row shows its title, activity, snooze date, identifier and date",
        ).toEqual(
          expect.arrayContaining([
            expect.stringContaining(commenter.displayName),
            "Snoozed until",
            task.identifier,
            ...times,
          ]),
        );
        expect(overlapsAndSpills(shown)).toEqual([]);
      }).toPass();
    } finally {
      await context.close();
    }
  });
}

function accentOf(element: Element) {
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const pixel = canvas.getContext("2d", { willReadFrequently: true });
  if (pixel === null) throw new Error("A canvas draws in two dimensions");
  const inSrgb = (color: string) => {
    pixel.clearRect(0, 0, 1, 1);
    pixel.fillStyle = color;
    pixel.fillRect(0, 0, 1, 1);
    return [...pixel.getImageData(0, 0, 1, 1).data];
  };
  const probe = document.createElement("span");
  probe.style.backgroundColor = "var(--primary)";
  document.body.append(probe);
  const primary = getComputedStyle(probe).backgroundColor;
  probe.remove();
  const indicator = getComputedStyle(element, "::before");
  return {
    height: indicator.height,
    indicator: inSrgb(indicator.backgroundColor),
    primary: inSrgb(primary),
  };
}

test("the selected task tab has a two pixel accent indicator in the primary color, in the light and the dark theme", async ({
  browser,
}) => {
  await showScreen(
    browser,
    {
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 1,
      colorScheme: "light",
    },
    screen("my-tasks-assigned"),
    world,
    async (page) => {
      const selected = page
        .getByRole("navigation", { name: "My tasks" })
        .locator('[aria-current="page"]');
      await expect(selected).toHaveCount(1);
      const primaries: number[][] = [];
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await expect(async () => {
          const accent = await selected.evaluate(accentOf);
          expect(accent.height).toBe("2px");
          expect(accent.primary[3], "the primary color is opaque").toBe(255);
          expect(
            accent.indicator,
            `the indicator has the ${colorScheme} primary color`,
          ).toEqual(accent.primary);
          primaries.push(accent.primary);
        }).toPass();
      }
      expect(primaries[0], "each theme has its own primary color").not.toEqual(
        primaries[1],
      );
    },
  );
});

function uncoveredWhole(element: Element): string | null {
  const box = element.getBoundingClientRect();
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
      const shown =
        hit === null ? "nothing" : hit.outerHTML.slice(0, 120).trim();
      return `${element.outerHTML.slice(0, 80)} at ${Math.round(x)},${Math.round(y)} shows ${shown}`;
    }
  }
  return null;
}

test("at 200% zoom of a 1280x800 window, Tab through a New task draft long enough to scroll shows each focused field and the title error whole and uncovered, and the footer stays in view and in place", async ({
  browser,
}) => {
  const api = await signedInApi(personas.viewer);
  const team = await api.request(getProjectRoute, {
    params: { key: world.project.key },
  });
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: "Website delivery for every regional storefront",
      leadTeamId: team.id,
    },
  });
  await showScreen(
    browser,
    { ...zoomedWindows["1280x800"], colorScheme: "light" },
    screen("composer"),
    world,
    async (page) => {
      const dialog = page.getByRole("dialog", { name: "New task" });
      const title = dialog.getByRole("textbox", { name: "Title" });
      const description = dialog.getByRole("textbox", { name: "Description" });
      const footer = ["Discard", "Cancel", "Create task"].map((name) =>
        dialog.getByRole("button", { name, exact: true }),
      );
      const create = dialog.getByRole("button", { name: "Create task" });
      await expect(title).toBeFocused();
      await expect(description).toBeVisible();
      await expect(propertyChip(dialog, "Status")).toBeEnabled();
      await page.keyboard.press("Tab");
      await expect(description).toBeFocused();
      await page.keyboard.type("Step 1: check the hero images");
      await page.keyboard.press("Enter");
      await page.keyboard.type("Step 2: compress them");
      await page.keyboard.press("Enter");
      await page.keyboard.type("Step 3: compare the page weight");
      await expect
        .poll(
          () =>
            title.evaluate((field) => {
              let scroller = field.parentElement;
              while (
                scroller !== null &&
                scroller.scrollHeight <= scroller.clientHeight
              ) {
                scroller = scroller.parentElement;
              }
              return scroller?.closest('[role="dialog"]')
                ? scroller.scrollHeight - scroller.clientHeight
                : 0;
            }),
          { message: "the draft scrolls inside the dialog" },
        )
        .toBeGreaterThan(40);

      const footerAt = await create.boundingBox();
      if (footerAt === null) throw new Error("Create task is laid out");
      const expectShownAboveTheFooter = (target: Locator) =>
        expect(async () => {
          expect(await target.evaluate(uncoveredWhole)).toBeNull();
          for (const button of footer) {
            expect(await button.evaluate(uncoveredWhole)).toBeNull();
          }
          const [button, frame] = await boxesOf(create, dialog);
          expect(button).toEqual(footerAt);
          expect(
            frame.y + frame.height - button.y - button.height,
          ).toBeGreaterThanOrEqual(12);
        }).toPass();

      await page.keyboard.press("Shift+Tab");
      await expect(title).toBeFocused();
      await expectShownAboveTheFooter(title);
      const projectField = dialog.getByLabel("Project", { exact: true });
      await expect(projectField).toBeEnabled();
      const labels = dialog.getByRole("button", {
        name: "Labels",
        exact: true,
      });
      await expect(labels).toBeEnabled();
      for (const field of [
        description,
        propertyChip(dialog, "Status"),
        propertyChip(dialog, "Priority"),
        propertyChip(dialog, "Assignee"),
        dialog.getByLabel("Delegate"),
        labels,
        ...Array<Locator>(dateFieldStops).fill(dialog.getByLabel("Due date")),
        projectField,
        ...footer,
      ]) {
        await page.keyboard.press("Tab");
        await expect(field).toBeFocused();
        await expectShownAboveTheFooter(field);
      }

      await expect(create).toBeEnabled();
      await page.keyboard.press("Enter");
      const error = dialog.getByText("Enter a title.");
      await expect(error).toBeVisible();
      await expect(title).toBeFocused();
      await expectShownAboveTheFooter(title);
      await expectShownAboveTheFooter(error);
    },
  );
  await api.request(archiveOutcomeRoute, { params: { id: outcome.id } });
});

test("at 200% zoom of a 1280x800 window, when the server fails to create a New task draft long enough to scroll, Enter in Title shows the reason as an alert whole, uncovered and in view beside the footer, and keeps the typed text", async ({
  browser,
}) => {
  await showScreen(
    browser,
    { ...zoomedWindows["1280x800"], colorScheme: "light" },
    screen("composer"),
    world,
    async (page) => {
      const dialog = page.getByRole("dialog", { name: "New task" });
      const title = dialog.getByRole("textbox", { name: "Title" });
      const description = dialog.getByRole("textbox", { name: "Description" });
      await expect(title).toBeFocused();
      await expect(propertyChip(dialog, "Status")).toBeEnabled();
      let attempts = 0;
      await page.context().route("**/api/v1/tasks", (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        attempts++;
        return route.fulfill({
          status: 500,
          contentType: "application/problem+json",
          json: {
            type: "about:blank",
            title: "Internal Server Error",
            status: 500,
          },
        });
      });
      const typedTitle = "Plan the image cutover";
      const lines = [
        "Step 1: check the hero images",
        "Step 2: compress them",
        "Step 3: compare the page weight",
        "Step 4: check the pages on a phone",
      ];
      await page.keyboard.type(typedTitle);
      await page.keyboard.press("Tab");
      await expect(description).toBeFocused();
      for (const [index, line] of lines.entries()) {
        if (index > 0) await page.keyboard.press("Enter");
        await page.keyboard.type(line);
      }
      await expect
        .poll(
          () =>
            title.evaluate((field) => {
              let scroller = field.parentElement;
              while (
                scroller !== null &&
                scroller.scrollHeight <= scroller.clientHeight
              ) {
                scroller = scroller.parentElement;
              }
              return scroller?.closest('[role="dialog"]')
                ? scroller.scrollHeight - scroller.clientHeight
                : 0;
            }),
          { message: "the draft scrolls inside the dialog" },
        )
        .toBeGreaterThan(40);
      await page.keyboard.press("Shift+Tab");
      await expect(title).toBeFocused();
      await expect(
        dialog.getByRole("button", { name: "Create task" }),
      ).toBeEnabled();
      await page.keyboard.press("Enter");

      const alert = dialog.getByRole("alert");
      await expect(alert).toHaveText("Internal Server Error");
      expect(attempts, "Enter sent one create request").toBe(1);
      await expect(alert).toBeInViewport({ ratio: 1 });
      await expect(async () => {
        expect(await alert.evaluate(uncoveredWhole)).toBeNull();
        for (const name of ["Cancel", "Create task"]) {
          expect(
            await dialog
              .getByRole("button", { name, exact: true })
              .evaluate(uncoveredWhole),
          ).toBeNull();
        }
      }).toPass();
      await expect(title).toHaveValue(typedTitle);
      for (const line of lines) await expect(description).toContainText(line);
    },
  );
});

test("board lane and status reorder buttons have 24 pixel targets", async ({
  browser,
}) => {
  const look = {
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    colorScheme: "light",
  } as const;
  for (const [id, name] of [
    ["project-board", /New task in/],
    ["settings-project-statuses", /Move .* (up|down)/],
  ] as const) {
    await showScreen(browser, look, screen(id), world, async (page) => {
      const buttons = page.getByRole("button", { name });
      await expect(async () => {
        expect(await buttons.count()).toBeGreaterThan(0);
        for (const button of await buttons.all()) {
          const box = await button.boundingBox();
          if (box === null) throw new Error("Missing button box");
          expect(box.width).toBeGreaterThanOrEqual(24);
          expect(box.height).toBeGreaterThanOrEqual(24);
        }
      }).toPass();
    });
  }
});

test("project name and member fields take the full row at narrow widths", async ({
  browser,
}) => {
  await showScreen(
    browser,
    {
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 1,
      colorScheme: "light",
    },
    screen("settings-project"),
    world,
    async (page) => {
      const name = page
        .getByRole("region", { name: "General" })
        .getByLabel("Name");
      const key = page
        .getByRole("region", { name: "General" })
        .getByLabel("Key");
      await expect(async () => {
        const [nameBox, keyBox] = await boxesOf(name, key);
        if (nameBox === null || keyBox === null)
          throw new Error("Missing field box");
        expect(nameBox.width).toBeCloseTo(keyBox.width, 0);
        expect(nameBox.y + nameBox.height).toBeLessThanOrEqual(keyBox.y);
      }).toPass();
      await page.goto(`/teams/${world.project.key}/settings/members`);
      const person = page.getByLabel("Add member");
      const role = page.getByLabel("Role", { exact: true });
      await expect(async () => {
        const [personBox, roleBox] = await boxesOf(person, role);
        if (personBox === null || roleBox === null)
          throw new Error("Missing member fields");
        expect(personBox.width).toBeCloseTo(roleBox.width, 0);
        expect(personBox.y + personBox.height).toBeLessThanOrEqual(roleBox.y);
      }).toPass();
    },
  );
});

const checklist =
  "- [ ] Copy the images\n- [x] Point the domain\n- [ ] Tell the team";

async function teamsWithChecklists() {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const lead = await api.request(createProjectRoute, {
    body: { key: `H${suffix}`, name: `Harbor ${suffix}` },
  });
  const other = await api.request(createProjectRoute, {
    body: { key: `I${suffix}`, name: `Island ${suffix}` },
  });
  const member = await newReader(api, lead);
  await api.request(setProjectMemberRoute, {
    params: { key: other.key, actorId: member.user.id },
    body: { role: "member" },
  });
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: `Ferry ${suffix}`,
      leadTeamId: lead.id,
      teamIds: [lead.id, other.id],
    },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: lead.id, title: "Move it", description: checklist },
  });
  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: checklist },
  });
  return { member, other, outcome, task };
}

const settingsPages: {
  path: string;
  heading: string;
  opens?: { button: string; shows: (page: Page) => Locator };
}[] = [
  { path: "members", heading: "Members" },
  {
    path: "security",
    heading: "Security",
    opens: {
      button: "Add identity provider",
      shows: (page) =>
        page
          .getByRole("form", { name: "New identity provider" })
          .getByRole("checkbox")
          .first(),
    },
  },
  {
    path: "oauth-clients",
    heading: "OAuth clients",
    opens: {
      button: "New OAuth client",
      shows: (page) => page.getByRole("dialog").getByRole("radio").first(),
    },
  },
  { path: "agents", heading: "Agents" },
  { path: "audit-log", heading: "Audit log" },
  { path: "github", heading: "GitHub" },
  {
    path: "webhooks",
    heading: "Webhooks",
    opens: {
      button: "New webhook",
      shows: (page) =>
        page
          .getByRole("form", { name: "New webhook" })
          .getByRole("checkbox")
          .first(),
    },
  },
];

for (const size of sizes.filter(
  ({ deviceScaleFactor }) => deviceScaleFactor === 1,
)) {
  test(`every checkbox, radio, switch and icon button takes clicks on at least 24 by 24 pixels, and a disabled button takes its own, at ${size.label}`, async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const look = { ...size, colorScheme: "light" } as const;
    const seen = new Set<string>();
    const check = async (page: Page, place: string) => {
      const hits = await page.evaluate(controlHits);
      for (const { kind, state } of hits) seen.add(`${state} ${kind}`);
      expect
        .soft(
          hits
            .filter(
              ({ kind, state, width, height, takesClickAtCenter }) =>
                (kind !== "text button" &&
                  Math.min(width, height) < smallestHitArea) ||
                (state === "disabled" && !takesClickAtCenter),
            )
            .map(
              ({ kind, state, name, width, height }) =>
                `${state} ${kind} "${name}": ${width}x${height}`,
            ),
          `${place} at ${size.id}`,
        )
        .toEqual([]);
    };

    for (const each of screens) {
      if (!appliesTo(each, size)) continue;
      await showScreen(browser, look, each, world, (page) =>
        check(page, each.id),
      );
    }

    const admin = await openPageAs(browser, look, "viewer");
    try {
      for (const { path, heading, opens } of settingsPages) {
        await admin.page.goto(`/settings/admin/${path}`);
        await expect(
          admin.page.getByRole("heading", {
            name: heading,
            level: 1,
            exact: true,
          }),
        ).toBeVisible();
        await check(admin.page, path);
        if (opens === undefined) continue;
        await admin.page
          .getByRole("button", { name: opens.button, exact: true })
          .click();
        await expect(opens.shows(admin.page)).toBeVisible();
        await check(admin.page, `${path}, ${opens.button}`);
      }
    } finally {
      await admin.context.close();
    }

    const { member, other, outcome, task } = await teamsWithChecklists();
    const { context, page } = await openPageAs(
      browser,
      look,
      member.credentials,
    );
    try {
      await page.goto(`/tasks/${task.identifier}`);
      const editable = page
        .getByRole("textbox", { name: "Description" })
        .getByRole("checkbox");
      await expect(editable).toHaveCount(3);
      await expect(
        page.getByRole("region", { name: "Activity" }).getByRole("checkbox", {
          disabled: true,
        }),
      ).toHaveCount(3);
      await check(page, "checklists");
      await page.evaluate("window.scrollTo(0, 0)");
      await editable.first().click({ position: { x: -4, y: -4 }, force: true });
      await expect(editable.first()).toBeChecked();

      await page.goto(`/project/${outcome.id}`);
      await expect(page.getByLabel("Project name")).toHaveValue(outcome.name);
      if (size.viewport.width < 1024) {
        await page.getByRole("button", { name: "Properties" }).click();
      }
      await expect(
        page.getByRole("button", { name: /^Remove Island/ }),
      ).toBeEnabled();
      await check(page, "project with two teams");

      await page.goto("/projects");
      await page
        .getByRole("button", { name: "Create project" })
        .first()
        .click();
      await expect(
        page.getByRole("dialog").getByRole("checkbox", { name: other.name }),
      ).toBeVisible();
      await check(page, "create project with two teams");
    } finally {
      await context.close();
    }

    expect([...seen]).toEqual(
      expect.arrayContaining([
        "enabled checkbox",
        "disabled checkbox",
        "enabled radio",
        "enabled switch",
        "enabled icon button",
        "disabled icon button",
      ]),
    );
  });
}

test("a click on a disabled button does nothing, not even to a control below it", async ({
  browser,
}) => {
  await showScreen(
    browser,
    {
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
      colorScheme: "light",
    },
    screen("settings-project-statuses"),
    world,
    async (page) => {
      const disabled = page
        .getByRole("button", { name: /^Move .* up$/ })
        .first();
      await expect(disabled).toBeDisabled();
      await disabled.scrollIntoViewIfNeeded();
      await disabled.evaluate((button) => {
        const below = document.createElement("button");
        below.textContent = "Below";
        below.style.cssText = "position: absolute; inset: 0; z-index: -1";
        below.addEventListener("click", () => {
          below.textContent = "Clicked";
        });
        const row = button.closest("li");
        if (row === null) throw new Error("Missing row");
        row.style.cssText = "position: relative; isolation: isolate";
        row.append(below);
      });
      const below = page.getByRole("button", { name: "Below" });
      const box = await disabled.boundingBox();
      if (box === null) throw new Error("Missing button box");
      const y = box.y + box.height / 2;
      await page.mouse.click(box.x + box.width / 2, y);
      await expect(below).toBeVisible();
      await page.mouse.click(box.x - 6, y);
      await expect(page.getByRole("button", { name: "Clicked" })).toBeVisible();
    },
  );
});
