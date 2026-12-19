export type ReflowRule =
  | "a region that scrolls sideways lies within the viewport"
  | "sideways overflow stays inside a region that scrolls"
  | "no action label is truncated"
  | "a table row's actions are in view without scrolling the table"
  | "no text is cut off by the viewport or a clipping ancestor";

export function reflowFaults(): Record<ReflowRule, string[]> {
  type Span = { left: number; right: number };
  const rounding = 1;
  const viewportWidth = document.documentElement.clientWidth;
  const styles = new Map<Element, CSSStyleDeclaration>();

  function styleOf(element: Element): CSSStyleDeclaration {
    let style = styles.get(element);
    if (style === undefined) {
      style = getComputedStyle(element);
      styles.set(element, style);
    }
    return style;
  }

  function shown(element: Element): boolean {
    if (
      !element.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
      })
    ) {
      return false;
    }
    const box = element.getBoundingClientRect();
    return box.width > rounding && box.height > rounding;
  }

  function described(element: Element, problem: string): string {
    const box = element.getBoundingClientRect();
    const text = (element.textContent ?? "").replace(/\s+/g, " ").trim();
    const name = element.getAttribute("aria-label");
    const label = name === null ? text.slice(0, 60) : `${name} | ${text}`;
    return `<${element.tagName.toLowerCase()}> "${label}" at x ${Math.round(box.left)} to ${Math.round(box.right)}, y ${Math.round(box.top)}, ${Math.round(box.width)}x${Math.round(box.height)}: ${problem}`;
  }

  function clips(element: Element): boolean {
    return styleOf(element).overflowX !== "visible";
  }

  function scrollsSideways(element: Element): boolean {
    const { overflowX } = styleOf(element);
    return (
      (overflowX === "auto" || overflowX === "scroll") &&
      element.scrollWidth > element.clientWidth + rounding
    );
  }

  function paddingBox(element: Element): Span {
    const left = element.getBoundingClientRect().left + element.clientLeft;
    return { left, right: left + element.clientWidth };
  }

  function within(span: Span, box: Span): Span {
    return {
      left: Math.max(span.left, box.left),
      right: Math.min(span.right, box.right),
    };
  }

  function establishesFixedContainingBlock(style: CSSStyleDeclaration) {
    return (
      style.transform !== "none" ||
      style.filter !== "none" ||
      style.perspective !== "none" ||
      /paint|layout|strict|content/.test(style.contain)
    );
  }

  function clippingAncestors(element: Element): Element[] {
    const chain: Element[] = [];
    let position = styleOf(element).position;
    for (
      let ancestor = element.parentElement;
      ancestor !== null && ancestor !== document.documentElement;
      ancestor = ancestor.parentElement
    ) {
      const style = styleOf(ancestor);
      if (position === "fixed" && !establishesFixedContainingBlock(style)) {
        continue;
      }
      if (
        position === "absolute" &&
        style.position === "static" &&
        !establishesFixedContainingBlock(style)
      ) {
        continue;
      }
      chain.push(ancestor);
      position = style.position;
    }
    return chain;
  }

  function ownTextExtent(element: Element): Span | null {
    let left = Number.POSITIVE_INFINITY;
    let right = Number.NEGATIVE_INFINITY;
    for (const node of element.childNodes) {
      if (node.nodeType !== Node.TEXT_NODE) continue;
      if ((node.textContent ?? "").trim() === "") continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const line of range.getClientRects()) {
        if (line.width <= 0 || line.height <= 0) continue;
        left = Math.min(left, line.left);
        right = Math.max(right, line.right);
      }
    }
    return left > right ? null : { left, right };
  }

  const elements = [...document.body.querySelectorAll("*")].filter(shown);

  const scrollRegionsOffScreen = elements
    .filter(scrollsSideways)
    .filter((region) => {
      const box = region.getBoundingClientRect();
      return box.left < -rounding || box.right > viewportWidth + rounding;
    })
    .map((region) =>
      described(
        region,
        `scrolls sideways but the viewport is ${viewportWidth} wide`,
      ),
    );

  const controlSelector =
    "button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=link], [role=switch], [role=checkbox]";

  const rowActionsOutOfView = elements
    .filter(
      (element) =>
        element.matches(controlSelector) && element.closest("td, th") !== null,
    )
    .flatMap((control) => {
      let region = control.parentElement;
      while (region !== null && !scrollsSideways(region)) {
        region = region.parentElement;
      }
      if (region === null) return [];
      const visible = paddingBox(region);
      const box = control.getBoundingClientRect();
      if (
        box.left >= visible.left - rounding &&
        box.right <= visible.right + rounding
      ) {
        return [];
      }
      return [
        described(
          control,
          `sits in a table that scrolls sideways and shows only x ${Math.round(visible.left)} to ${Math.round(visible.right)} without scrolling`,
        ),
      ];
    });

  const overflowOutsideScrollRegions = elements
    .filter(
      (element) =>
        !clips(element) &&
        element.clientWidth > 0 &&
        element.scrollWidth > element.clientWidth + rounding,
    )
    .map((element) =>
      described(
        element,
        `content is ${element.scrollWidth} wide in a ${element.clientWidth} box that does not scroll`,
      ),
    );

  const actionSelector =
    "button, a, [role=button], [role=link], [role=tab], [role=menuitem], [role=menuitemradio], [role=menuitemcheckbox], [role=option], summary, label";

  function labelOf(element: Element): string {
    return (element.textContent ?? "").replace(/\s+/g, " ").trim();
  }

  function cutsItsText(element: Element): string | null {
    const style = styleOf(element);
    if (
      style.overflowX !== "visible" &&
      element.scrollWidth > element.clientWidth + rounding
    ) {
      return `${style.textOverflow === "ellipsis" ? "ellipsis" : "clip"} at ${element.clientWidth} of ${element.scrollWidth} wide`;
    }
    if (
      style.overflowY !== "visible" &&
      element.scrollHeight > element.clientHeight + rounding
    ) {
      return `clipped at ${element.clientHeight} of ${element.scrollHeight} high`;
    }
    return null;
  }

  function namesContent(action: HTMLElement): boolean {
    return (
      action instanceof HTMLAnchorElement &&
      /^\/(tasks|projects)\/[^/]+$/.test(new URL(action.href).pathname)
    );
  }

  const truncatedActionLabels = elements
    .filter(
      (element): element is HTMLElement =>
        element instanceof HTMLElement &&
        element.matches(actionSelector) &&
        !namesContent(element),
    )
    .flatMap((action) => {
      const label = labelOf(action);
      if (label === "") return [];
      if (
        action.clientWidth > 0 &&
        action.scrollWidth > action.clientWidth + rounding
      ) {
        return [
          described(
            action,
            `the label is ${action.scrollWidth} wide in a ${action.clientWidth} box`,
          ),
        ];
      }
      const cut = [action, ...action.querySelectorAll("*")]
        .filter((holder) => labelOf(holder) === label)
        .map(cutsItsText)
        .find((each): each is string => each !== null);
      return cut === undefined
        ? []
        : [described(action, `the label is cut: ${cut}`)];
    });

  const cutText = elements.flatMap((element) => {
    const text = ownTextExtent(element);
    if (text === null) return [];
    if (clips(element) && scrollsSideways(element)) return [];
    let shownText = clips(element) ? within(text, paddingBox(element)) : text;
    let clip: Span = {
      left: Number.NEGATIVE_INFINITY,
      right: Number.POSITIVE_INFINITY,
    };
    let insideScrollRegion = false;
    for (const ancestor of clippingAncestors(element)) {
      if (!clips(ancestor)) continue;
      if (scrollsSideways(ancestor)) {
        insideScrollRegion = true;
        break;
      }
      const box = paddingBox(ancestor);
      if (box.right - box.left <= rounding) return [];
      if (styleOf(ancestor).textOverflow === "ellipsis") {
        shownText = within(shownText, box);
      } else {
        clip = within(clip, box);
      }
    }
    if (!insideScrollRegion) {
      clip = within(clip, { left: 0, right: viewportWidth });
    }
    const cutLeft = shownText.left < clip.left - rounding;
    const cutRight = shownText.right > clip.right + rounding;
    if (!cutLeft && !cutRight) return [];
    return [
      described(
        element,
        `text runs from ${Math.round(shownText.left)} to ${Math.round(shownText.right)} but shows only from ${Math.round(clip.left)} to ${Math.round(clip.right)}`,
      ),
    ];
  });

  return {
    "a region that scrolls sideways lies within the viewport":
      scrollRegionsOffScreen,
    "sideways overflow stays inside a region that scrolls":
      overflowOutsideScrollRegions,
    "no action label is truncated": truncatedActionLabels,
    "a table row's actions are in view without scrolling the table":
      rowActionsOutOfView,
    "no text is cut off by the viewport or a clipping ancestor": cutText,
  };
}

export function focusIndicatorOfActiveElement(): string | null {
  const focused = document.activeElement;
  if (focused === null || focused === document.body) {
    return "nothing has focus";
  }
  const name =
    focused.getAttribute("aria-label") ??
    (focused.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  const description = `<${focused.tagName.toLowerCase()}> "${name}"`;
  if (!focused.matches(":focus-visible")) {
    return `${description} does not match :focus-visible`;
  }
  for (const pseudo of [null, "::before", "::after"]) {
    const style = getComputedStyle(focused, pseudo);
    const transparent = /rgba\(.*,\s*0\)$|transparent/.test(style.outlineColor);
    if (
      style.outlineStyle !== "none" &&
      Number.parseFloat(style.outlineWidth) > 0 &&
      !transparent
    ) {
      return null;
    }
    if (style.boxShadow !== "none") return null;
  }
  return `${description} has no outline or box-shadow under :focus-visible`;
}
