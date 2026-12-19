import { randomBytes } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import {
  type Browser,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import {
  createProjectRoute,
  createTaskRoute,
  listStatusesRoute,
  type Project,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import {
  appliesTo,
  type Look,
  openScreenPage,
  type Screen,
  screens,
  settle,
  sizes,
  zoomedWindows,
} from "./acceptance/screens.ts";
import { seedAcceptanceWorld, type World } from "./acceptance/world.ts";
import {
  focusIndicatorOfActiveElement,
  reflowFaults,
} from "./acceptance/zoom.ts";
import { workspaceName } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";

const wcagAa = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

let world: World;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  world = await seedAcceptanceWorld();
});

async function axeViolations(
  page: Page,
  only: (axe: AxeBuilder) => AxeBuilder,
): Promise<string[]> {
  const { violations } = await only(
    new AxeBuilder({ page })
      .setLegacyMode()
      .options({ resultTypes: ["violations"] }),
  ).analyze();
  return violations.flatMap((violation) =>
    violation.nodes.map(
      (node) =>
        `${violation.id} at ${node.target.join(" ")}: ${(node.failureSummary ?? violation.help).replace(/\s+/g, " ")}`,
    ),
  );
}

const softly = expect.configure({ soft: true });

type NamedLook = Look & { id: string };

async function showIn(page: Page, look: Look) {
  await page.setViewportSize(look.viewport);
  await page.emulateMedia({ colorScheme: look.colorScheme });
  await page.evaluate(
    () =>
      new Promise((painted) =>
        requestAnimationFrame(() => requestAnimationFrame(painted)),
      ),
  );
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter(
          (animation) =>
            animation.effect?.getComputedTiming().iterations !==
            Number.POSITIVE_INFINITY,
        )
        .map(({ finished }) => finished),
    ),
  );
}

async function eachScreen(
  browser: Browser,
  looks: readonly [NamedLook, ...NamedLook[]],
  check: (page: Page, screen: Screen, look: NamedLook) => Promise<void>,
) {
  const [opening] = looks;
  const shown = screens.filter((screen) => appliesTo(screen, opening));
  test.setTimeout(shown.length * 20_000);
  for (const screen of shown) {
    await test.step(`${screen.id}: ${screen.title}`, async () => {
      const { context, page } = await openScreenPage(
        browser,
        opening,
        screen.viewer,
      );
      try {
        await screen.open(page, world);
        await settle(page, world, screen.viewer);
        for (const look of looks.filter((each) => appliesTo(screen, each))) {
          await showIn(page, look);
          await check(page, screen, look);
        }
      } finally {
        await context.close();
      }
    });
  }
}

for (const size of sizes.filter(
  ({ deviceScaleFactor }) => deviceScaleFactor === 1,
)) {
  test(`axe finds no WCAG 2.2 A or AA violation on any acceptance screen at ${size.label}, light and dark`, async ({
    browser,
  }) => {
    await eachScreen(
      browser,
      [
        { ...size, colorScheme: "light" },
        { ...size, colorScheme: "dark" },
      ],
      async (page, screen, look) => {
        softly(
          await axeViolations(page, (axe) => axe.withTags(wcagAa)),
          `${screen.id} at ${look.id}, ${look.colorScheme}`,
        ).toEqual([]);
      },
    );
  });
}

const zoomLooks: [NamedLook, NamedLook] = [
  {
    ...zoomedWindows["1440x900"],
    id: "200% zoom of a 1440x900 window",
    colorScheme: "light",
  },
  {
    ...zoomedWindows["1280x800"],
    id: "200% zoom of a 1280x800 window",
    colorScheme: "light",
  },
];

test("at 200% zoom of a 1440x900 and a 1280x800 window every acceptance screen keeps sideways scrolling inside on-screen regions, every action label and line of text whole, each table row's actions in view, and every target to the WCAG 2.2 target size", async ({
  browser,
}) => {
  await eachScreen(browser, zoomLooks, async (page, screen, look) => {
    for (const [rule, offenders] of Object.entries(
      await page.evaluate(reflowFaults),
    )) {
      softly(offenders, `${rule}: ${screen.id} at ${look.id}`).toEqual([]);
    }
    softly(
      await axeViolations(page, (axe) => axe.withRules(["target-size"])),
      `axe target-size: ${screen.id} at ${look.id}`,
    ).toEqual([]);
    await expectNoHorizontalScroll(page, softly);
  });
});

test("the 200% zoom checks name the one offender of each kind on a page built with one of each", async ({
  page,
}) => {
  await page.setViewportSize({ width: 400, height: 600 });
  await page.setContent(`
    <body style="margin: 0; font: 14px sans-serif">
      <button style="width: 40px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis">Revoke access</button>
      <div style="width: 100px; overflow: hidden"><p style="width: 300px">A sentence far wider than its frame</p></div>
      <div style="width: 100px"><span style="display: inline-block; width: 200px">Spills</span></div>
      <div style="position: relative; left: 300px; width: 200px; overflow-x: auto"><div style="width: 400px">Off screen</div></div>
      <div style="width: 200px; overflow-x: auto">
        <table style="white-space: nowrap"><tr><td>Release automation</td><td>Mar 4, 2026, 6:12 PM</td><td><button>Revoke</button></td></tr></table>
      </div>
    </body>
  `);
  expect(await page.evaluate(reflowFaults)).toEqual({
    "a region that scrolls sideways lies within the viewport": [
      expect.stringContaining('"Off screen"'),
    ],
    "sideways overflow stays inside a region that scrolls": [
      expect.stringContaining('"Spills"'),
    ],
    "no action label is truncated": [
      expect.stringContaining('"Revoke access"'),
    ],
    "a table row's actions are in view without scrolling the table": [
      expect.stringContaining('"Revoke"'),
    ],
    "no text is cut off by the viewport or a clipping ancestor": [
      expect.stringContaining('"A sentence far wider than its frame"'),
    ],
  });
});

test("axe as wired here reports contrast, target size and page title violations on a page built with them, and only target size when asked for that rule alone", async ({
  page,
}) => {
  await page.setContent(`
    <p style="color: #bbbbbb; background: #ffffff">Faint words</p>
    <button style="width: 12px; height: 12px; padding: 0">a</button><button style="width: 12px; height: 12px; padding: 0">b</button>
  `);
  const ruleOf = (violation: string) => violation.split(" ", 1)[0];
  expect(
    (await axeViolations(page, (axe) => axe.withTags(wcagAa))).map(ruleOf),
  ).toEqual(
    expect.arrayContaining(["color-contrast", "target-size", "document-title"]),
  );
  expect(
    new Set(
      (await axeViolations(page, (axe) => axe.withRules(["target-size"]))).map(
        ruleOf,
      ),
    ),
  ).toEqual(new Set(["target-size"]));
});

function suffix() {
  return randomBytes(3).toString("hex").toUpperCase();
}

async function gardenWithATask(api: Client) {
  const key = `Z${suffix()}`;
  const project: Project = await api.request(createProjectRoute, {
    body: { key, name: `Garden ${key}` },
  });
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key },
  });
  const todo = statuses.find((status) => status.name === "Todo");
  if (todo === undefined) throw new Error("A new project has a Todo status");
  await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: `Weed the beds ${suffix()}`,
      statusId: todo.id,
    },
  });
  return project;
}

async function openGardenAsAMember(page: Page) {
  const { api } = await workspace();
  const project = await gardenWithATask(api);
  const reader = await newReader(api, project);
  await signIn(page, reader.credentials);
  await page.goto(`/projects/${project.key}`);
  await expect(
    page.getByRole("main").locator("[data-row]").first(),
  ).toBeVisible();
}

async function moveFocusTo(
  page: Page,
  key: "Tab" | "ArrowDown",
  target: Locator,
  unseen: string[],
) {
  const focused = () =>
    target.evaluate((element) => element === document.activeElement);
  for (let press = 0; press < 30 && !(await focused()); press++) {
    await page.keyboard.press(key);
    await noteFocusIndicator(page, unseen);
  }
  await expect(target).toBeFocused();
  await noteFocusIndicator(page, unseen);
}

async function noteFocusIndicator(page: Page, unseen: string[]) {
  const missing = await page.evaluate(focusIndicatorOfActiveElement);
  if (missing !== null && !unseen.includes(missing)) unseen.push(missing);
}

for (const look of zoomLooks) {
  test.describe(`by keyboard alone at ${look.id}`, () => {
    test.use({
      viewport: look.viewport,
      deviceScaleFactor: look.deviceScaleFactor,
    });

    test("Tab reaches New task, the title is typed, Enter creates the task and opens it, and every stop shows a focus indicator", async ({
      page,
    }) => {
      await openGardenAsAMember(page);
      const unseen: string[] = [];
      await moveFocusTo(
        page,
        "Tab",
        page.getByRole("button", { name: "New task", exact: true }),
        unseen,
      );
      await page.keyboard.press("Enter");
      await expect(
        page
          .getByRole("dialog", { name: "New task" })
          .getByRole("textbox", { name: "Title" }),
      ).toBeFocused();
      await noteFocusIndicator(page, unseen);
      const name = `Water the ferns ${suffix()}`;
      await page.keyboard.type(name);
      await page.keyboard.press("Enter");
      await expect(
        page.getByRole("heading", { level: 1, name, exact: true }),
      ).toBeVisible();
      expect(unseen).toEqual([]);
    });

    test("Tab reaches the command menu, typing filters it, an arrow moves the active command, Enter runs it, and every stop shows a focus indicator", async ({
      page,
    }) => {
      await openGardenAsAMember(page);
      const unseen: string[] = [];
      await moveFocusTo(
        page,
        "Tab",
        page.getByRole("button", { name: "Command menu" }),
        unseen,
      );
      await page.keyboard.press("Enter");
      const menu = page.getByRole("dialog", { name: "Command menu" });
      await expect(menu.getByRole("combobox")).toBeFocused();
      await noteFocusIndicator(page, unseen);
      await page.keyboard.type("go to");
      const active = menu.getByRole("option", { selected: true });
      await expect(active).toHaveText("Go to Inbox");
      await page.keyboard.press("ArrowDown");
      await expect(active).toHaveText("Go to My tasks");
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/\/my-tasks\/assigned$/);
      expect(unseen).toEqual([]);
    });

    test("Tab reaches the navigation drawer, the workspace menu opens from the keyboard, an arrow reaches Settings, Enter opens it, and every stop shows a focus indicator", async ({
      page,
    }) => {
      await openGardenAsAMember(page);
      const unseen: string[] = [];
      await moveFocusTo(
        page,
        "Tab",
        page.getByRole("button", { name: "Open navigation" }),
        unseen,
      );
      await page.keyboard.press("Enter");
      const drawer = page.getByRole("dialog", { name: workspaceName });
      await moveFocusTo(
        page,
        "Tab",
        drawer.getByRole("button", { name: workspaceName, exact: true }),
        unseen,
      );
      await page.keyboard.press("Enter");
      await moveFocusTo(
        page,
        "ArrowDown",
        page.getByRole("menuitem", { name: "Settings" }),
        unseen,
      );
      await page.keyboard.press("Enter");
      await expect(
        page.getByRole("heading", { level: 1, name: "Notifications" }),
      ).toBeVisible();
      expect(unseen).toEqual([]);
    });

    test("Tab reaches a list row's status picker, Enter opens it, an arrow reaches In Progress, Enter changes the status, and every stop shows a focus indicator", async ({
      page,
    }) => {
      await openGardenAsAMember(page);
      const unseen: string[] = [];
      await moveFocusTo(
        page,
        "Tab",
        page.getByRole("button", { name: "Status: Todo" }),
        unseen,
      );
      await page.keyboard.press("Enter");
      await moveFocusTo(
        page,
        "ArrowDown",
        page.getByRole("menuitem", { name: "In Progress" }),
        unseen,
      );
      await page.keyboard.press("Enter");
      await expect(
        page
          .getByRole("region", { name: "In Progress" })
          .getByRole("button", { name: "Status: In Progress" }),
      ).toBeVisible();
      expect(unseen).toEqual([]);
    });
  });
}
