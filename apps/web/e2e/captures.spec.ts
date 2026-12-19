import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "@playwright/test";
import { capturePath, indexPage } from "./acceptance/index-page.ts";
import {
  acceptanceAreas,
  appliesTo,
  openScreenPage,
  screens,
  settle,
  variants,
} from "./acceptance/screens.ts";
import { seedAcceptanceWorld, type World } from "./acceptance/world.ts";

const capturesDir = resolve(
  fileURLToPath(new URL("..", import.meta.url)),
  process.env.RESOLAY_CAPTURES_DIR || "captures",
);

function capturedCommit(): string {
  return (
    process.env.RESOLAY_CAPTURES_COMMIT ||
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  );
}

let world: World;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  world = await seedAcceptanceWorld();
});

test.afterAll(() => {
  const captured = new Set(
    screens
      .flatMap((screen) =>
        variants.map((variant) => capturePath(screen, variant)),
      )
      .filter((path) => existsSync(join(capturesDir, path))),
  );
  mkdirSync(capturesDir, { recursive: true });
  writeFileSync(
    join(capturesDir, "index.html"),
    indexPage({
      areas: acceptanceAreas,
      screens,
      variants,
      captured,
      commit: capturedCommit(),
      date: new Date().toISOString().slice(0, 10),
    }),
  );
});

for (const variant of variants) {
  for (const screen of screens.filter((each) => appliesTo(each, variant))) {
    test(`${screen.id} at ${variant.id}: ${screen.title}`, async ({
      browser,
    }) => {
      const file = join(capturesDir, capturePath(screen, variant));
      rmSync(file, { force: true });
      const { context, page } = await openScreenPage(
        browser,
        variant,
        screen.viewer,
      );
      try {
        await screen.open(page, world);
        await settle(page, world, screen.viewer);
        mkdirSync(dirname(file), { recursive: true });
        await page.screenshot({
          path: file,
          animations: "disabled",
          caret: "hide",
          mask: screen.masked?.(page) ?? [],
          maskColor: "#808080",
        });
      } finally {
        await context.close();
      }
    });
  }
}
