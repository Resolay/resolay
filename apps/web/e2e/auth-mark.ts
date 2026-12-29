import { expect, type Page } from "@playwright/test";

export const authMarkThemes = [
  {
    colorScheme: "light",
    tileFill: "rgb(8, 45, 90)",
    arcs: "rgb(255, 255, 255)",
    star: "rgb(237, 179, 51)",
  },
  {
    colorScheme: "dark",
    tileFill: null,
    arcs: "rgb(202, 228, 255)",
    star: "rgb(242, 205, 100)",
  },
] as const;

type AuthMarkTheme = (typeof authMarkThemes)[number];

export function lookOf(theme: AuthMarkTheme) {
  return theme.tileFill ? "with the navy tile" : "without a tile";
}

function shapesOf(svg: string) {
  return [...svg.matchAll(/ d="([^"]*)"/g)].map(([, d]) => d);
}

export async function expectAuthMark(page: Page, theme: AuthMarkTheme) {
  const bar = page.getByRole("main").locator("header");
  await expect(bar.getByText("Resolay", { exact: true })).toBeVisible();
  const mark = bar.locator("svg");
  await expect(mark).toHaveAttribute("aria-hidden", "true");
  await expect(mark).toBeVisible();
  expect(await mark.boundingBox()).toMatchObject({ width: 32, height: 32 });

  const tile = mark.locator("rect");
  if (theme.tileFill) {
    await expect(tile).toBeVisible();
    await expect(tile).toHaveCSS("fill", theme.tileFill);
  } else {
    await expect(tile).toBeHidden();
  }
  const shapes = mark.locator("path");
  await expect(shapes).toHaveCount(3);
  await expect(shapes.nth(0)).toHaveCSS("fill", theme.arcs);
  await expect(shapes.nth(1)).toHaveCSS("fill", theme.arcs);
  await expect(shapes.nth(2)).toHaveCSS("fill", theme.star);

  const favicon = await (await page.request.get("/favicon.svg")).text();
  const markShapes = await shapes.evaluateAll((paths) =>
    paths.map((path) => path.getAttribute("d")),
  );
  expect(markShapes).toEqual(shapesOf(favicon));
}
