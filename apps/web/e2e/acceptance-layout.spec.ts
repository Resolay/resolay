import { expect, test } from "@playwright/test";
import { screens, showScreen, sizes } from "./acceptance/screens.ts";
import { seedAcceptanceWorld, type World } from "./acceptance/world.ts";

let world: World;
test.beforeAll(async () => {
  test.setTimeout(180_000);
  world = await seedAcceptanceWorld();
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
      },
    );
  });
}

test("narrow project task titles use the full row width", async ({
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
      const title = page.getByText("Compress the hero images", { exact: true });
      await expect(title).toBeVisible();
      expect(
        await title.evaluate(
          (element) => element.scrollWidth <= element.clientWidth,
        ),
      ).toBe(true);
    },
  );
});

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
      const box = await menu.boundingBox();
      if (box === null) throw new Error("Missing menu box");
      expect(box.y + box.height).toBeLessThanOrEqual(450);
      await menu.getByRole("menuitem", { name: "Set as default" }).focus();
      await expect(
        menu.getByRole("menuitem", { name: "Set as default" }),
      ).toBeInViewport();
    },
  );
});

for (const [id, title] of [
  ["my-tasks-created", "Compress the hero images"],
  ["inbox", "Write the launch announcement"],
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
        expect(
          await text.evaluate(
            (element) => element.scrollWidth <= element.clientWidth,
          ),
        ).toBe(true);
      },
    );
  });
}

test("the selected task tab has a two pixel accent indicator", async ({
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
      const indicator = await selected.evaluate((element) => {
        const style = getComputedStyle(element, "::before");
        return {
          height: style.height,
          color: style.backgroundColor,
          primary: getComputedStyle(element)
            .getPropertyValue("--primary")
            .trim(),
        };
      });
      expect(indicator.height).toBe("2px");
      expect(indicator.color).not.toBe("rgba(0, 0, 0, 0)");
    },
  );
});

test("composer validation preserves the footer bottom gap", async ({
  browser,
}) => {
  await showScreen(
    browser,
    {
      viewport: { width: 720, height: 450 },
      deviceScaleFactor: 2,
      colorScheme: "light",
    },
    screen("composer"),
    world,
    async (page) => {
      const dialog = page.getByRole("dialog", { name: "New task" });
      const create = dialog.getByRole("button", { name: "Create task" });
      const gap = async () => {
        await create.scrollIntoViewIfNeeded();
        return dialog.evaluate((element) => {
          const button = element.querySelector('button[type="submit"]');
          if (button === null) throw new Error("Missing submit button");
          return (
            element.getBoundingClientRect().bottom -
            button.getBoundingClientRect().bottom
          );
        });
      };
      const before = await gap();
      await create.click();
      await expect(dialog.getByText("Enter a title.")).toBeVisible();
      const after = await gap();
      expect(after).toBeGreaterThanOrEqual(12);
      expect(Math.abs(after - before)).toBeLessThanOrEqual(1);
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
    ["settings-project", /Move .* (up|down)/],
  ] as const) {
    await showScreen(browser, look, screen(id), world, async (page) => {
      const buttons = page.getByRole("button", { name });
      expect(await buttons.count()).toBeGreaterThan(0);
      for (const button of await buttons.all()) {
        const box = await button.boundingBox();
        if (box === null) throw new Error("Missing button box");
        expect(box.width).toBeGreaterThanOrEqual(24);
        expect(box.height).toBeGreaterThanOrEqual(24);
      }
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
        .getByRole("region", { name: "Name and key" })
        .getByLabel("Name");
      const key = page
        .getByRole("region", { name: "Name and key" })
        .getByLabel("Key");
      const nameBox = await name.boundingBox();
      const keyBox = await key.boundingBox();
      if (nameBox === null || keyBox === null)
        throw new Error("Missing field box");
      expect(nameBox.width).toBeCloseTo(keyBox.width, 0);
      expect(nameBox.y + nameBox.height).toBeLessThanOrEqual(keyBox.y);
      const person = page.getByLabel("Add member");
      const role = page.getByLabel("Role", { exact: true });
      const personBox = await person.boundingBox();
      const roleBox = await role.boundingBox();
      if (personBox === null || roleBox === null)
        throw new Error("Missing member fields");
      expect(personBox.width).toBeCloseTo(roleBox.width, 0);
      expect(personBox.y + personBox.height).toBeLessThanOrEqual(roleBox.y);
    },
  );
});
