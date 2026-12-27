import { expect, type Locator } from "./test.ts";

export async function expectFocusOn(target: Locator) {
  try {
    await expect(target).toBeFocused();
  } catch (error) {
    const found = await target.page().evaluate(() => {
      const element = document.activeElement?.cloneNode() as Element | null;
      const menus = document.querySelectorAll('[role="menu"]').length;
      return `${element?.outerHTML}, page has focus: ${document.hasFocus()}, menus: ${menus}`;
    });
    throw new Error(`${(error as Error).message}\nFocus is on ${found}`);
  }
}
