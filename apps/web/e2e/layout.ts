import { expect, type Locator, type Page } from "@playwright/test";
import type { Look } from "./acceptance/screens.ts";

export async function expectNoHorizontalScroll(
  page: Page,
  check: typeof expect = expect,
) {
  await check
    .poll(
      () =>
        page.evaluate<boolean>(
          "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
        ),
      { message: `${page.url()} scrolls sideways` },
    )
    .toBe(true);
}

export async function expectEllipsis(text: Locator) {
  await expect(text).toHaveCSS("text-overflow", "ellipsis");
  await expect
    .poll(() =>
      text.evaluate((element) => element.scrollWidth > element.clientWidth),
    )
    .toBe(true);
}

type Box = Pick<DOMRect, "x" | "y" | "width" | "height">;

export async function boxesOf<T extends [Locator, ...Locator[]]>(
  ...targets: T
) {
  const handles = await Promise.all(
    targets.map((target) => target.elementHandle()),
  );
  try {
    const boxes = await targets[0].page().evaluate(
      (elements) =>
        elements.map((element) => {
          if (!element.isConnected || !element.getClientRects().length)
            throw new Error("Expected a laid out element");
          const { x, y, width, height } = element.getBoundingClientRect();
          return { x, y, width, height };
        }),
      handles,
    );
    return boxes as { [K in keyof T]: Box };
  } finally {
    await Promise.all(handles.map((handle) => handle.dispose()));
  }
}

export async function resizeApp(
  page: Page,
  size: { width: number; height: number },
) {
  await page.setViewportSize(size);
  const navigation = size.width < 768 ? "header" : "aside";
  await expect(page.locator(`${navigation} + div > main#main`)).toBeVisible();
}

export async function showIn(
  page: Page,
  look: Pick<Look, "viewport" | "colorScheme">,
) {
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
