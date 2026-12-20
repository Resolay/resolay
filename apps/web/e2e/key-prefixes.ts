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

export function onThePage(page: Page, secret: string): Promise<boolean> {
  return page.evaluate(
    (wanted) => (document.body.textContent ?? "").includes(wanted),
    secret,
  );
}
