import { expect, type Page } from "@playwright/test";

export async function expectNoHorizontalScroll(page: Page) {
  expect(
    await page.evaluate<boolean>(
      "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
    ),
  ).toBe(true);
}
