import AxeBuilder from "@axe-core/playwright";
import {
  createProjectRoute,
  createTaskRoute,
  listStatusesRoute,
  type Project,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { expectFocusShown, moveFocusTo } from "./acceptance/keyboard.ts";
import {
  appliesTo,
  type Look,
  type Screen,
  screens,
  showScreen,
  sizes,
  zoomedWindows,
} from "./acceptance/screens.ts";
import { seedAcceptanceWorld, type World } from "./acceptance/world.ts";
import { reflowFaults } from "./acceptance/zoom.ts";
import { uniqueSuffix, workspaceName } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { type Browser, expect, type Page, test } from "./test.ts";

const wcagAa = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

let world: World;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  world = await seedAcceptanceWorld(browser);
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
    await test.step(`${screen.id}: ${screen.title}`, () =>
      showScreen(browser, opening, screen, world, async (page) => {
        for (const look of looks.filter((each) => appliesTo(screen, each))) {
          await showIn(page, look);
          await check(page, screen, look);
        }
      }));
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

const smallerZoom: NamedLook = {
  ...zoomedWindows["1280x800"],
  id: "200% zoom of a 1280x800 window",
  colorScheme: "light",
};

const zoomLooks: [NamedLook, NamedLook] = [
  {
    ...zoomedWindows["1440x900"],
    id: "200% zoom of a 1440x900 window",
    colorScheme: "light",
  },
  smallerZoom,
];

test("at 200% zoom of a 1440x900 and a 1280x800 window every acceptance screen keeps sideways scrolling inside on-screen regions, every action label and line of text whole, each table row's actions in view, and every target to the WCAG 2.2 target size", async ({
  browser,
}) => {
  await eachScreen(browser, zoomLooks, async (page, screen, look) => {
    await softly
      .poll(
        async () =>
          Object.entries(await page.evaluate(reflowFaults)).filter(
            ([, offenders]) => offenders.length > 0,
          ),
        { message: `reflow rules that ${screen.id} at ${look.id} breaks` },
      )
      .toEqual([]);
    softly(
      await axeViolations(page, (axe) => axe.withRules(["target-size"])),
      `axe target-size: ${screen.id} at ${look.id}`,
    ).toEqual([]);
    await expectNoHorizontalScroll(page, softly);
  });
});

test("the 200% zoom checks name the one offender of each kind on a page built with one of each, among them text cut by an ancestor, by its own box and from below, text a one pixel box or ancestor hides, and an action fixed below the bottom edge, and pass a task title that ends in an ellipsis, text kept for screen readers only and text below the fold of a page that scrolls", async ({
  page,
}) => {
  await page.setViewportSize({ width: 400, height: 600 });
  await page.setContent(`
    <body style="margin: 0; font: 14px sans-serif">
      <button style="width: 40px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis">Revoke access</button>
      <a href="https://example.test/tasks/WEB-1" style="display: block; width: 80px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis">Move the image pipeline to the new CDN</a>
      <div style="width: 100px; overflow: hidden"><p style="width: 300px">A sentence far wider than its frame</p></div>
      <p style="width: 100px; overflow: hidden; white-space: nowrap">A line that its own box clips</p>
      <div style="height: 8px; overflow: hidden"><p style="margin: 0">A line cropped from below</p></div>
      <p style="height: 1px; overflow: hidden; margin: 0">A line its own one pixel box hides</p>
      <div style="height: 1px; overflow: hidden"><p style="margin: 0">A line a one pixel ancestor hides</p></div>
      <span style="position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap">Read aloud only</span>
      <span style="position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap">Also read aloud only</span>
      <div style="width: 100px"><span style="display: inline-block; width: 200px">Spills</span></div>
      <div style="position: relative; left: 300px; width: 200px; overflow-x: auto"><div style="width: 400px">Off screen</div></div>
      <div style="width: 200px; overflow-x: auto">
        <table style="white-space: nowrap"><tr><td>Release automation</td><td>Mar 4, 2026, 6:12 PM</td><td><button>Revoke</button></td></tr></table>
      </div>
      <div style="position: fixed; left: 0; top: calc(100vh - 8px)"><button style="line-height: 24px">Cropped action</button></div>
      <p style="margin-top: 900px">Below the fold</p>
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
    "no text is cut off by its own box, a clipping ancestor or the viewport": [
      expect.stringContaining('"A sentence far wider than its frame"'),
      expect.stringContaining('"A line that its own box clips"'),
      expect.stringContaining('"A line cropped from below"'),
      expect.stringContaining('"A line its own one pixel box hides"'),
      expect.stringContaining('"A line a one pixel ancestor hides"'),
      expect.stringContaining('"Cropped action"'),
    ],
  });
});

test("the 200% zoom check names text below the bottom edge of a page that cannot scroll, unless a modal dialog hides that page", async ({
  page,
}) => {
  await page.setViewportSize({ width: 400, height: 600 });
  const locked = (hidden: boolean) => `<!doctype html>
    <body style="margin: 0; font: 14px sans-serif; overflow: hidden">
      <main ${hidden ? 'aria-hidden="true"' : ""}>
        <p style="margin: 0 0 900px">Above the fold</p>
        <p>Out of reach below the fold</p>
      </main>
    </body>
  `;
  await page.setContent(locked(false));
  expect(
    (await page.evaluate(reflowFaults))[
      "no text is cut off by its own box, a clipping ancestor or the viewport"
    ],
  ).toEqual([expect.stringContaining('"Out of reach below the fold"')]);
  await page.setContent(locked(true));
  expect(
    (await page.evaluate(reflowFaults))[
      "no text is cut off by its own box, a clipping ancestor or the viewport"
    ],
  ).toEqual([]);
});

async function cutTextOn(page: Page, content: string) {
  await page.setViewportSize({ width: 400, height: 600 });
  await page.setContent(
    `<!doctype html><body style="margin: 0; font: 14px sans-serif">${content}</body>`,
  );
  return (await page.evaluate(reflowFaults))[
    "no text is cut off by its own box, a clipping ancestor or the viewport"
  ];
}

test("the 200% zoom check names text in a scroll area that no scrolling brings above the bottom edge, and passes the text above it", async ({
  page,
}) => {
  expect(
    await cutTextOn(
      page,
      `<div style="position: fixed; top: 400px; height: 300px; overflow-y: auto">
        <p style="margin: 0 0 500px">Scrolls into view</p><p>Ends below the edge</p>
      </div>`,
    ),
  ).toEqual([expect.stringContaining('"Ends below the edge"')]);
});

test("the 200% zoom check names text below the bottom edge that sticks there however far the page scrolls, and passes sticky text that the end of the page brings into view", async ({
  page,
}) => {
  const stuck = (height: number) => `<div style="height: 2000px">
    <div style="position: sticky; top: 0; height: ${height}px">
      <p style="margin: 0 0 650px">Top of the panel</p><p>End of the panel</p>
    </div>
  </div>`;
  expect(await cutTextOn(page, stuck(600))).toEqual([
    expect.stringContaining('"End of the panel"'),
  ]);
  expect(await cutTextOn(page, stuck(900))).toEqual([]);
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
  return uniqueSuffix().toUpperCase();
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

test.describe(`by keyboard alone at ${smallerZoom.id}`, () => {
  test.use({
    viewport: smallerZoom.viewport,
    deviceScaleFactor: smallerZoom.deviceScaleFactor,
  });

  test("Tab reaches New task, the title is typed, Enter creates the task and opens it, and every stop shows a focus indicator", async ({
    page,
  }) => {
    await openGardenAsAMember(page);
    await moveFocusTo(
      page,
      "Tab",
      page.getByRole("button", { name: "New task", exact: true }),
    );
    await page.keyboard.press("Enter");
    await expectFocusShown(
      page,
      page
        .getByRole("dialog", { name: "New task" })
        .getByRole("textbox", { name: "Title" }),
    );
    const name = `Water the ferns ${suffix()}`;
    await page.keyboard.type(name);
    await expect(
      page
        .getByRole("dialog", { name: "New task" })
        .getByRole("button", { name: "Create task" }),
    ).toBeEnabled();
    await page.keyboard.press("Enter");
    const open = page.getByRole("link", { name: "Open", exact: true });
    await expectFocusShown(
      page,
      page.getByRole("button", { name: "New task", exact: true }),
    );
    await moveFocusTo(page, "Tab", open);
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { level: 1, name, exact: true }),
    ).toBeVisible();
  });

  test("Tab reaches the command menu, typing filters it, an arrow moves the active command, Enter runs it, and every stop shows a focus indicator", async ({
    page,
  }) => {
    await openGardenAsAMember(page);
    await moveFocusTo(
      page,
      "Tab",
      page.getByRole("button", { name: "Command menu" }),
    );
    await page.keyboard.press("Enter");
    const menu = page.getByRole("dialog", { name: "Command menu" });
    await expectFocusShown(page, menu.getByRole("combobox"));
    await page.keyboard.type("go to");
    const active = menu.getByRole("option", { selected: true });
    await expect(active).toContainText("Go to Inbox");
    await page.keyboard.press("ArrowDown");
    await expect(active).toContainText("Go to My tasks");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/my-tasks\/assigned$/);
  });

  test("Tab reaches the navigation drawer, the workspace menu opens from the keyboard, an arrow reaches Settings, Enter opens it, and every stop shows a focus indicator", async ({
    page,
  }) => {
    await openGardenAsAMember(page);
    await moveFocusTo(
      page,
      "Tab",
      page.getByRole("button", { name: "Open navigation" }),
    );
    await page.keyboard.press("Enter");
    const drawer = page.getByRole("dialog", { name: workspaceName });
    await moveFocusTo(
      page,
      "Tab",
      drawer.getByRole("button", { name: workspaceName, exact: true }),
    );
    await page.keyboard.press("Enter");
    await moveFocusTo(
      page,
      "ArrowDown",
      page.getByRole("menuitem", { name: "Settings" }),
    );
    await page.keyboard.press("Enter");
    const settings = page.getByRole("dialog", {
      name: "Settings",
      exact: true,
    });
    await expectFocusShown(
      page,
      settings.getByRole("link", { name: "Preferences", exact: true }),
    );
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { level: 1, name: "Preferences" }),
    ).toBeFocused();
  });

  test("Tab reaches a list row's status picker, Enter opens it, an arrow reaches In Progress, Enter changes the status, and every stop shows a focus indicator", async ({
    page,
  }) => {
    await openGardenAsAMember(page);
    await moveFocusTo(
      page,
      "Tab",
      page.getByRole("button", { name: "Status: Todo" }),
    );
    await page.keyboard.press("Enter");
    await moveFocusTo(
      page,
      "ArrowDown",
      page.getByRole("menuitem", { name: "In Progress" }),
    );
    await page.keyboard.press("Enter");
    await expect(
      page
        .getByRole("region", { name: "In Progress" })
        .getByRole("button", { name: "Status: In Progress" }),
    ).toBeVisible();
  });
});
