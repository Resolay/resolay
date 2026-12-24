import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { claimCapturesFolder, claimedPath } from "../scripts/capture-folder.ts";
import {
  capturePath,
  capturesDir,
  indexPage,
} from "./acceptance/index-page.ts";
import {
  acceptanceAreas,
  appliesTo,
  screens,
  showScreen,
  variants,
} from "./acceptance/screens.ts";
import { seedAcceptanceWorld, type World } from "./acceptance/world.ts";
import { runVariable } from "./instance.ts";
import { expect, type Locator, test } from "./test.ts";

const captures = variants.flatMap((variant) =>
  screens
    .filter((screen) => appliesTo(screen, variant))
    .map((screen) => ({ screen, variant, path: capturePath(screen, variant) })),
);

function thisRun(): string {
  const run = process.env[runVariable];
  if (!run) {
    throw new Error(
      `${runVariable} is unset, though the global setup sets it.`,
    );
  }
  return run;
}

let world: World;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  claimCapturesFolder(
    capturesDir,
    ["index.html", ...captures.map(({ path }) => path)],
    thisRun(),
  );
  world = await seedAcceptanceWorld(browser);
});

test.afterAll(() => {
  const index = claimedPath(capturesDir, "index.html", thisRun());
  writeFileSync(
    index,
    indexPage({
      areas: acceptanceAreas,
      screens,
      variants,
      captured: new Set(
        captures
          .map(({ path }) => path)
          .filter((path) => existsSync(join(capturesDir, path))),
      ),
      commit: process.env.E2E_COMMIT ?? "unknown",
      date: new Date().toISOString().slice(0, 10),
    }),
  );
});

for (const { screen, variant, path } of captures) {
  test(`${screen.id} at ${variant.id}: ${screen.title}`, async ({
    browser,
  }) => {
    rmSync(claimedPath(capturesDir, path, thisRun()), { force: true });
    await showScreen(browser, variant, screen, world, async (page) => {
      await expect(
        page.getByText("You will not see it again"),
        "no secret that is shown once is on the screen",
      ).toHaveCount(0);
      const mask: Locator[] = [];
      if (screen.masked !== undefined) {
        const masked = screen.masked.locate(page);
        await expect(masked, "every masked element is found").toHaveCount(
          screen.masked.count,
        );
        for (const each of await masked.all()) await expect(each).toBeVisible();
        mask.push(masked);
      }
      const image = await page.screenshot({
        animations: "disabled",
        caret: "hide",
        mask,
        maskColor: "#808080",
      });
      const file = claimedPath(capturesDir, path, thisRun());
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, image);
    });
  });
}
