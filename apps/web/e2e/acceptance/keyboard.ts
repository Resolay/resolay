import { expect, type Locator, type Page } from "@playwright/test";
import { withoutKeyMaterial } from "../../scripts/failure-artifacts.ts";

export type FocusStop = {
  id: number | null;
  element: string;
  dialog: string | null;
  missingIndicator: string | null;
};

type Control = { tag: string; name: string };

type SeenStop = {
  id: number | null;
  control: Control | null;
  dialog: string | null;
  problem: string | null;
};

function seenFocusStop(): SeenStop {
  const focused = document.activeElement;
  if (focused === null || focused === document.body) {
    return {
      id: null,
      control: null,
      dialog: null,
      problem: "nothing has focus",
    };
  }
  const registry = window as Window & {
    focusStops?: Map<Element, number>;
    unfocusedDates?: Map<Element, string[]>;
  };
  registry.focusStops ??= new Map();
  registry.unfocusedDates ??= new Map();
  if (!registry.focusStops.has(focused)) {
    registry.focusStops.set(focused, registry.focusStops.size);
  }
  const dialog = focused.closest('[role="dialog"]');
  const stop = {
    id: registry.focusStops.get(focused) ?? null,
    control: {
      tag: focused.tagName.toLowerCase(),
      name:
        focused.getAttribute("aria-label") ??
        (focused.textContent ?? "").replace(/\s+/g, " ").trim(),
    },
    dialog:
      dialog === null
        ? null
        : (dialog.getAttribute("aria-label") ??
          document.getElementById(dialog.getAttribute("aria-labelledby") ?? "")
            ?.textContent ??
          ""),
  };
  const onCalendarButton =
    focused instanceof HTMLInputElement &&
    focused.type === "date" &&
    !focused.matches(":focus");
  if (!onCalendarButton && !focused.matches(":focus-visible")) {
    return { ...stop, problem: "does not match :focus-visible" };
  }
  const box = focused.getBoundingClientRect();
  if (
    !focused.checkVisibility({
      opacityProperty: true,
      visibilityProperty: true,
    }) ||
    box.width <= 0 ||
    box.height <= 0 ||
    box.right <= 0 ||
    box.bottom <= 0 ||
    box.left >= innerWidth ||
    box.top >= innerHeight
  ) {
    return { ...stop, problem: "is not visible in the viewport" };
  }
  if (onCalendarButton) return { ...stop, problem: null };

  function alpha(color: string): number {
    if (color === "transparent") return 0;
    const slashed = /\/\s*([\d.]+)(%?)\s*\)$/.exec(color);
    if (slashed !== null) {
      return Number(slashed[1]) / (slashed[2] === "%" ? 100 : 1);
    }
    const commas = /^rgba\(.*,\s*([\d.]+)\s*\)$/.exec(color);
    return commas === null ? 1 : Number(commas[1]);
  }

  function shows(style: CSSStyleDeclaration, pseudo: string | null): boolean {
    if (pseudo === null) return true;
    const size = [style.width, style.height].map(Number.parseFloat);
    return (
      style.display !== "none" &&
      style.content !== "none" &&
      style.content !== "normal" &&
      !size.some((each) => each <= 0)
    );
  }

  function shownShadow(shadow: string): boolean {
    const color =
      /(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^)]*\)|transparent/.exec(
        shadow,
      )?.[0] ?? "";
    const [x = 0, y = 0, blur = 0, spread = 0] = (
      shadow.replace(color, "").match(/-?[\d.]+px/g) ?? []
    ).map(Number.parseFloat);
    return alpha(color) > 0 && (x !== 0 || y !== 0 || blur > 0 || spread > 0);
  }

  function indicators(of: Element): string[] {
    return [null, "::before", "::after"].flatMap((pseudo) => {
      const style = getComputedStyle(of, pseudo);
      if (!shows(style, pseudo)) return [];
      const part = pseudo ?? "the element";
      const outline =
        style.outlineStyle !== "none" &&
        Number.parseFloat(style.outlineWidth) > 0 &&
        alpha(style.outlineColor) > 0
          ? [
              `${part} outline ${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor} offset ${style.outlineOffset}`,
            ]
          : [];
      const shadows = style.boxShadow
        .split(/,(?![^(]*\))/)
        .filter(shownShadow)
        .map((shadow) => `${part} shadow ${shadow.trim()}`);
      return [...outline, ...shadows];
    });
  }

  const target = focused as HTMLElement;
  const still = new CSSStyleSheet();
  still.replaceSync("*, *::before, *::after { transition: none !important; }");
  const sheets = document.adoptedStyleSheets;
  document.adoptedStyleSheets = [...sheets, still];
  const focusEvents = ["focus", "blur", "focusin", "focusout"];
  const unseen = (event: Event) => event.stopImmediatePropagation();
  for (const type of focusEvents) addEventListener(type, unseen, true);
  const selection = document.getSelection();
  const ranges =
    selection === null || !target.isContentEditable
      ? []
      : Array.from({ length: selection.rangeCount }, (_, index) =>
          selection.getRangeAt(index),
        );
  const field =
    target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
      ? target
      : null;
  const caret =
    field === null
      ? null
      : ([
          field.selectionStart,
          field.selectionEnd,
          field.selectionDirection,
        ] as const);
  let whenFocused: string[];
  let withoutFocus: string[];
  const seenWithoutFocus = registry.unfocusedDates.get(target);
  try {
    whenFocused = indicators(target);
    if (seenWithoutFocus !== undefined) {
      withoutFocus = seenWithoutFocus;
    } else {
      target.blur();
      withoutFocus =
        document.activeElement === target ? whenFocused : indicators(target);
      target.focus({ preventScroll: true, focusVisible: true } as FocusOptions);
      if (field !== null && caret !== null && caret[0] !== null) {
        field.setSelectionRange(caret[0], caret[1], caret[2] ?? undefined);
      }
      if (ranges.length > 0 && selection !== null) {
        selection.removeAllRanges();
        for (const range of ranges) selection.addRange(range);
      }
      if (field?.type === "date") {
        registry.unfocusedDates.set(target, withoutFocus);
      }
    }
  } finally {
    for (const type of focusEvents) removeEventListener(type, unseen, true);
    document.adoptedStyleSheets = sheets;
  }
  if (document.activeElement !== target || !target.matches(":focus-visible")) {
    return {
      ...stop,
      problem:
        "lost its focus or :focus-visible while the check looked at it without focus",
    };
  }
  return whenFocused.some((each) => !withoutFocus.includes(each))
    ? { ...stop, problem: null }
    : {
        ...stop,
        problem:
          "shows no visible outline or box-shadow that it lacks without focus",
      };
}

function described(control: Control | null): string {
  return control === null
    ? "the page"
    : `<${control.tag}> "${withoutKeyMaterial(control.name)}"`;
}

export async function activeFocusStop(page: Page): Promise<FocusStop> {
  const { id, control, dialog, problem } = await page.evaluate(seenFocusStop);
  const element = described(control);
  return {
    id,
    element,
    dialog: dialog === null ? null : withoutKeyMaterial(dialog),
    missingIndicator:
      problem === null || control === null ? problem : `${element} ${problem}`,
  };
}

type Tabbable = { element: string; visited: boolean };

function seenTabbableControls(
  within: string,
): { control: Control; visited: boolean }[] {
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
    .map((control) => ({
      control: {
        tag: control.tagName.toLowerCase(),
        name:
          control.getAttribute("aria-label") ??
          (control.textContent ?? "").replace(/\s+/g, " ").trim(),
      },
      visited: visited.has(control),
    }));
}

export async function tabbableControls(
  page: Page,
  within: string,
): Promise<Tabbable[]> {
  return (await page.evaluate(seenTabbableControls, within)).map(
    ({ control, visited }) => ({ element: described(control), visited }),
  );
}

export type FocusKey =
  | "Tab"
  | "Shift+Tab"
  | "ArrowDown"
  | "ArrowUp"
  | "j"
  | "k";

function focusedId(): number | null {
  const focused = document.activeElement;
  if (focused === null || focused === document.body) return null;
  const registry = window as Window & { focusStops?: Map<Element, number> };
  registry.focusStops ??= new Map();
  if (!registry.focusStops.has(focused)) {
    registry.focusStops.set(focused, registry.focusStops.size);
  }
  return registry.focusStops.get(focused) ?? null;
}

export const dateFieldStops = 4;

export function onDateField(page: Page): Promise<boolean> {
  return page.evaluate(
    () =>
      document.activeElement instanceof HTMLInputElement &&
      document.activeElement.type === "date",
  );
}

export async function moveFocusTo(page: Page, key: FocusKey, target: Locator) {
  const stops: FocusStop[] = [];
  const focused = () =>
    target.evaluate((element) => element === document.activeElement);
  let before = await page.evaluate(focusedId);
  while (!(await focused())) {
    const limit = (await tabbableControls(page, "body")).length + 2;
    expect(
      stops.length,
      `${key} pressed ${limit} times never reached ${target}; focus went to ${stops.map(({ element }) => element).join(", ")}`,
    ).toBeLessThan(limit);
    const mayStay = await onDateField(page);
    await page.keyboard.press(key);
    if (!mayStay)
      await expect
        .poll(() => page.evaluate(focusedId), {
          message: `${key} moves focus on the way to ${target}`,
        })
        .not.toBe(before);
    const stop = await activeFocusStop(page);
    stops.push(stop);
    before = await page.evaluate(focusedId);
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
    (await activeFocusStop(page)).missingIndicator,
    `${target} shows a focus indicator`,
  ).toBeNull();
}
