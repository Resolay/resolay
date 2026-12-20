import { expect, type Page } from "@playwright/test";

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
