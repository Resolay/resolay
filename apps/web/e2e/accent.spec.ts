import { expect, type Locator, test } from "@playwright/test";
import { admin } from "./instance.ts";
import { workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

const navy = "rgb(8, 45, 90)";
const white = "rgb(255, 255, 255)";
const ice = "rgb(202, 228, 255)";
const lightGold = "rgb(237, 179, 51)";
const darkGold = "rgb(242, 205, 100)";

const themes = [
  {
    colorScheme: "light",
    buttonFill: navy,
    tileFill: navy,
    arcs: white,
    star: lightGold,
  },
  {
    colorScheme: "dark",
    buttonFill: ice,
    tileFill: null,
    arcs: ice,
    star: darkGold,
  },
] as const;

function shapesOf(svg: string) {
  return [...svg.matchAll(/ d="([^"]*)"/g)].map(([, d]) => d);
}

async function markBeforeText(label: Locator) {
  return label.evaluate((element) => {
    const mark = element.querySelector("svg");
    const text = [...element.childNodes].find(
      (node) => node.nodeType === node.TEXT_NODE,
    );
    if (!mark || !text) return false;
    const range = element.ownerDocument.createRange();
    range.selectNodeContents(text);
    return (
      mark.getBoundingClientRect().right <= range.getBoundingClientRect().left
    );
  });
}

for (const { colorScheme, buttonFill, tileFill, arcs, star } of themes) {
  test(`in the ${colorScheme} theme the workspace menu shows the favicon's mark at 18 px before Resolay, with ${tileFill ? "the navy tile" : "no tile"}, hidden from assistive technology, and the primary button takes the accent fill`, async ({
    page,
  }) => {
    const { project } = await workspace();
    await page.emulateMedia({ colorScheme });
    await signIn(page, admin);
    await page.goto(`/projects/${project.key}`);

    await expect(
      page.getByRole("button", { name: "New task", exact: true }),
    ).toHaveCSS("background-color", buttonFill);

    const menu = await openWorkspaceMenu(page);
    const label = menu.getByText("Resolay", { exact: true });
    await expect(label).toBeVisible();
    const mark = label.locator("svg");
    await expect(mark).toHaveAttribute("aria-hidden", "true");
    expect(await mark.boundingBox()).toMatchObject({ width: 18, height: 18 });
    expect(await markBeforeText(label)).toBe(true);

    const tileRect = mark.locator("rect");
    if (tileFill) {
      await expect(tileRect).toBeVisible();
      await expect(tileRect).toHaveCSS("fill", tileFill);
    } else {
      await expect(tileRect).toBeHidden();
    }
    const shapes = mark.locator("path");
    await expect(shapes).toHaveCount(3);
    await expect(shapes.nth(0)).toHaveCSS("fill", arcs);
    await expect(shapes.nth(1)).toHaveCSS("fill", arcs);
    await expect(shapes.nth(2)).toHaveCSS("fill", star);

    const favicon = await (await page.request.get("/favicon.svg")).text();
    const markShapes = await shapes.evaluateAll((paths) =>
      paths.map((path) => path.getAttribute("d")),
    );
    expect(markShapes).toEqual(shapesOf(favicon));
  });
}
