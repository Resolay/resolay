import { expect, type Locator, type Page } from "@playwright/test";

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
