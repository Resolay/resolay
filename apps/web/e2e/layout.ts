import { expect, type Page } from "@playwright/test";

export async function expectNoHorizontalScroll(
  page: Page,
  check: typeof expect = expect,
) {
  check(
    await page.evaluate<boolean>(
      "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
    ),
    `${page.url()} scrolls sideways`,
  ).toBe(true);
}
