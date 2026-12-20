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

export function uncoveredWhole(element: Element): string | null {
  const box = element.getBoundingClientRect();
  const inset = 3;
  const points = [
    [box.left + inset, box.top + inset],
    [box.right - inset, box.top + inset],
    [box.left + inset, box.bottom - inset],
    [box.right - inset, box.bottom - inset],
    [(box.left + box.right) / 2, (box.top + box.bottom) / 2],
  ] as const;
  for (const [x, y] of points) {
    const hit = document.elementFromPoint(x, y);
    if (hit === null || !element.contains(hit)) {
      const shown =
        hit === null ? "nothing" : hit.outerHTML.slice(0, 120).trim();
      return `${element.outerHTML.slice(0, 80)} at ${Math.round(x)},${Math.round(y)} shows ${shown}`;
    }
  }
  return null;
}
