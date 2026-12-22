import { expect, type Locator, type Page } from "./test.ts";

const prefixShape = /^rs[po]_[0-9A-Za-z]{8}…$/;

export function keyRows(table: Locator): Locator {
  return table.getByRole("rowgroup").last().getByRole("row");
}

function prefixesShown(rows: Locator): Promise<string[]> {
  return rows.evaluateAll((each) =>
    each.map((row) => row.querySelector("code")?.textContent?.trim() ?? ""),
  );
}

export async function showsPrefix(
  rows: Locator,
  prefix: string,
): Promise<boolean> {
  return (await prefixesShown(rows)).includes(`${prefix}…`);
}

export async function rowShowing(
  rows: Locator,
  prefix: string,
): Promise<Locator> {
  const at = (await prefixesShown(rows)).indexOf(`${prefix}…`);
  expect(at, "the position of the row that shows the prefix").not.toBe(-1);
  return rows.nth(at);
}

export async function cellsOf(row: Locator, prefix: string): Promise<string[]> {
  return (await row.getByRole("cell").allTextContents()).map((text) => {
    const shown = text.replace(/\s+/g, " ").trim();
    if (!prefixShape.test(shown)) return shown;
    return shown === `${prefix}…` ? "its prefix" : "another prefix";
  });
}

export async function namedRevokeFor(
  button: Locator,
  prefix: string,
): Promise<boolean> {
  const [, name] =
    /^- button "([^"]*)"/.exec(await button.ariaSnapshot()) ?? [];
  return name === `Revoke ${prefix}`;
}

export function stacked(table: Locator): Promise<boolean> {
  return table.evaluate(
    (element) => getComputedStyle(element).display === "block",
  );
}

export async function expectExplicitRoles(
  table: Locator,
  shape: { rows: number; columns: number },
) {
  const shown = await table.evaluate((element) => {
    const rolesOf = (selector: string) =>
      [...element.querySelectorAll(selector)].map((each) =>
        each.getAttribute("role"),
      );
    return {
      table: element.getAttribute("role"),
      rowgroups: rolesOf(":scope > thead, :scope > tbody"),
      rows: rolesOf("tr"),
      columnheaders: rolesOf("th"),
      cells: rolesOf("td"),
    };
  });
  expect(
    shown,
    "the table, its row groups, rows, column headers and cells name their roles, which CSS that stacks them would otherwise remove",
  ).toEqual({
    table: "table",
    rowgroups: ["rowgroup", "rowgroup"],
    rows: Array(shape.rows + 1).fill("row"),
    columnheaders: Array(shape.columns).fill("columnheader"),
    cells: Array(shape.rows * shape.columns).fill("cell"),
  });
}

export function onThePage(page: Page, secret: string): Promise<boolean> {
  return page.evaluate(
    (wanted) => (document.body.textContent ?? "").includes(wanted),
    secret,
  );
}

export function inThePageOrItsFields(
  page: Page,
  secret: string,
): Promise<boolean> {
  return page.evaluate(
    (wanted) =>
      document.documentElement.outerHTML.includes(wanted) ||
      [...document.querySelectorAll("input")].some(({ value }) =>
        value.includes(wanted),
      ),
    secret,
  );
}
