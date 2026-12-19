import { expect, type Locator, type Page } from "@playwright/test";

export type FocusStop = {
  id: number | null;
  element: string;
  dialog: string | null;
  missingIndicator: string | null;
};

export function activeFocusStop(): FocusStop {
  const focused = document.activeElement;
  if (focused === null || focused === document.body) {
    return {
      id: null,
      element: "the page",
      dialog: null,
      missingIndicator: "nothing has focus",
    };
  }
  const registry = window as Window & { focusStops?: Map<Element, number> };
  registry.focusStops ??= new Map();
  if (!registry.focusStops.has(focused)) {
    registry.focusStops.set(focused, registry.focusStops.size);
  }
  const name =
    focused.getAttribute("aria-label") ??
    (focused.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  const element = `<${focused.tagName.toLowerCase()}> "${name}"`;
  const dialog = focused.closest('[role="dialog"]');
  const stop = {
    id: registry.focusStops.get(focused) ?? null,
    element,
    dialog:
      dialog === null
        ? null
        : (dialog.getAttribute("aria-label") ??
          document.getElementById(dialog.getAttribute("aria-labelledby") ?? "")
            ?.textContent ??
          ""),
  };
  if (!focused.matches(":focus-visible")) {
    return {
      ...stop,
      missingIndicator: `${element} does not match :focus-visible`,
    };
  }
  for (const pseudo of [null, "::before", "::after"]) {
    const style = getComputedStyle(focused, pseudo);
    const transparent = /rgba\(.*,\s*0\)$|transparent/.test(style.outlineColor);
    if (
      style.outlineStyle !== "none" &&
      Number.parseFloat(style.outlineWidth) > 0 &&
      !transparent
    ) {
      return { ...stop, missingIndicator: null };
    }
    if (style.boxShadow !== "none") return { ...stop, missingIndicator: null };
  }
  return {
    ...stop,
    missingIndicator: `${element} has no outline or box-shadow under :focus-visible`,
  };
}

export type Tabbable = { element: string; visited: boolean };

export function tabbableControls(within: string): Tabbable[] {
  const visited =
    (window as Window & { focusStops?: Map<Element, number> }).focusStops ??
    new Map<Element, number>();
  const root = document.querySelector(within);
  if (root === null) throw new Error(`Nothing matches ${within}`);
  return [
    ...root.querySelectorAll<HTMLElement>(
      "a[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable]",
    ),
  ]
    .filter(
      (control) =>
        (control.tabIndex >= 0 ||
          (control.isContentEditable && !control.hasAttribute("tabindex"))) &&
        !control.matches(":disabled") &&
        control.closest("[inert]") === null &&
        !(control.parentElement?.isContentEditable ?? false) &&
        !(
          control instanceof HTMLInputElement &&
          control.type === "radio" &&
          !control.checked &&
          (control.form ?? document).querySelector(
            `input[type="radio"][name="${CSS.escape(control.name)}"]:checked`,
          ) !== null
        ) &&
        control.checkVisibility({ visibilityProperty: true }),
    )
    .map((control) => {
      const name =
        control.getAttribute("aria-label") ??
        (control.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
      return {
        element: `<${control.tagName.toLowerCase()}> "${name}"`,
        visited: visited.has(control),
      };
    });
}

export type FocusKey =
  | "Tab"
  | "Shift+Tab"
  | "ArrowDown"
  | "ArrowUp"
  | "j"
  | "k";

export async function moveFocusTo(page: Page, key: FocusKey, target: Locator) {
  const stops: FocusStop[] = [];
  const focused = () =>
    target.evaluate((element) => element === document.activeElement);
  while (!(await focused())) {
    const limit = (await page.evaluate(tabbableControls, "body")).length + 2;
    expect(
      stops.length,
      `${key} pressed ${limit} times never reached ${target}; focus went to ${stops.map(({ element }) => element).join(", ")}`,
    ).toBeLessThan(limit);
    const before = (await page.evaluate(activeFocusStop)).id;
    await page.keyboard.press(key);
    await expect
      .poll(async () => (await page.evaluate(activeFocusStop)).id, {
        message: `${key} moves focus on the way to ${target}`,
      })
      .not.toBe(before);
    stops.push(await page.evaluate(activeFocusStop));
  }
  expect(
    stops.flatMap(({ missingIndicator }) => missingIndicator ?? []),
    `focus stops on the way to ${target} without a visible focus indicator`,
  ).toEqual([]);
  await expectFocusShown(page, target);
}

export async function expectFocusShown(page: Page, target: Locator) {
  await expect(target).toBeFocused();
  expect(
    (await page.evaluate(activeFocusStop)).missingIndicator,
    `${target} shows a focus indicator`,
  ).toBeNull();
}
