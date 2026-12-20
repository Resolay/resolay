import { expect, type Page } from "@playwright/test";

export async function expectNoHorizontalScroll(page: Page) {
  await expect
    .poll(() =>
      page.evaluate<boolean>(
        "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
      ),
    )
    .toBe(true);
}
