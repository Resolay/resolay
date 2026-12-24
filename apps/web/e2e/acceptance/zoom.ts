type ReflowRule =
  | "a region that scrolls sideways lies within the viewport"
  | "sideways overflow stays inside a region that scrolls"
  | "no action label is truncated"
  | "a table row's actions are in view without scrolling the table"
  | "no text is cut off by its own box, a clipping ancestor or the viewport";

export function reflowFaults(): Record<ReflowRule, string[]> {
  type Box = { left: number; right: number; top: number; bottom: number };
  type Axis = "x" | "y";
  type Span = readonly [start: number, end: number];
  type Frame = { shows: Span; travel?: Span };
  const sides = { x: ["left", "right"], y: ["top", "bottom"] } as const;
  const rounding = 1;
  const viewportWidth = document.documentElement.clientWidth;
  const viewportHeight = Math.min(
    innerHeight,
    document.documentElement.clientHeight,
  );
  const styles = new Map<Element, CSSStyleDeclaration>();

  function styleOf(element: Element): CSSStyleDeclaration {
    let style = styles.get(element);
    if (style === undefined) {
      style = getComputedStyle(element);
      styles.set(element, style);
    }
    return style;
  }

  const rootStyle = styleOf(document.documentElement);
  const bodyGivesThePageItsOverflow =
    rootStyle.overflowX === "visible" && rootStyle.overflowY === "visible";
  const pageOverflowY = bodyGivesThePageItsOverflow
    ? styleOf(document.body).overflowY
    : rootStyle.overflowY;
  const pageScrollsDown =
    pageOverflowY !== "hidden" && pageOverflowY !== "clip";

  function visible(element: Element): boolean {
    return element.checkVisibility({
      opacityProperty: true,
      visibilityProperty: true,
    });
  }

  function shown(element: Element): boolean {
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

  function clipsOn(element: Element, axis: Axis): boolean {
    if (element === document.body && bodyGivesThePageItsOverflow) return false;
    const style = styleOf(element);
    return (axis === "x" ? style.overflowX : style.overflowY) !== "visible";
  }

  function clips(element: Element): boolean {
    return clipsOn(element, "x");
  }

  function scrollsOn(element: Element, axis: Axis): boolean {
    const style = styleOf(element);
    const overflow = axis === "x" ? style.overflowX : style.overflowY;
    const [content, shown] =
      axis === "x"
        ? [element.scrollWidth, element.clientWidth]
        : [element.scrollHeight, element.clientHeight];
    return (
      (overflow === "auto" || overflow === "scroll") &&
      content > shown + rounding
    );
  }

  function scrollsSideways(element: Element): boolean {
    return scrollsOn(element, "x");
  }

  function paddingBox(element: Element): Box {
    const box = element.getBoundingClientRect();
    const left = box.left + element.clientLeft;
    const top = box.top + element.clientTop;
    return {
      left,
      right: left + element.clientWidth,
      top,
      bottom: top + element.clientHeight,
    };
  }

  function spanOf(box: Box, axis: Axis): Span {
    return [box[sides[axis][0]], box[sides[axis][1]]];
  }

  function travelIn(
    scroller: Element,
    shows: Span,
    sticky: Element | null,
    axis: Axis,
  ): Span {
    const [back, most] =
      axis === "x"
        ? [scroller.scrollLeft, scroller.scrollWidth - scroller.clientWidth]
        : [scroller.scrollTop, scroller.scrollHeight - scroller.clientHeight];
    const on = most - back;
    if (sticky === null || sticky.parentElement === null) return [on, back];
    const [start, end] = spanOf(sticky.getBoundingClientRect(), axis);
    const within = spanOf(sticky.parentElement.getBoundingClientRect(), axis);
    const [before, after] = sides[axis].map((side) =>
      Number.parseFloat(styleOf(sticky)[side].replace("auto", "-Infinity")),
    ) as [number, number];
    return [
      Math.max(Math.min(on, start - shows[0] - before), on + end - within[1]),
      Math.max(
        Math.min(back, shows[1] - after - end),
        back + within[0] - start,
      ),
    ];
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

  function ownTextLines(element: Element): DOMRect[] {
    return [...element.childNodes]
      .filter(
        (node) =>
          node.nodeType === Node.TEXT_NODE &&
          (node.textContent ?? "").trim() !== "",
      )
      .flatMap((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return [...range.getClientRects()];
      })
      .filter((line) => line.width > 0 && line.height > 0);
  }

  function marksItsCut(clipper: Element, element: Element, axis: Axis) {
    const style = styleOf(clipper);
    const marked =
      axis === "x"
        ? style.textOverflow === "ellipsis"
        : style.getPropertyValue("-webkit-line-clamp") !== "none";
    let inner: Element | null = element;
    while (marked && inner !== null && inner !== clipper) {
      if (styleOf(inner).display !== "inline") return false;
      inner = inner.parentElement;
    }
    return marked && inner === clipper;
  }

  const visibleElements = [...document.body.querySelectorAll("*")].filter(
    visible,
  );

  const elements = visibleElements.filter(shown);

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

  function hiddenOnPurpose(chain: readonly Element[]): boolean {
    return chain.some((each) => {
      const style = styleOf(each);
      return style.clip !== "auto" || style.clipPath !== "none";
    });
  }

  function behindAModal(element: Element): boolean {
    return element.closest('[aria-hidden="true"], [inert]') !== null;
  }

  const cutText = visibleElements.flatMap((element) => {
    const lines = ownTextLines(element);
    if (lines.length === 0) return [];
    const chain = [element, ...clippingAncestors(element)];
    if (hiddenOnPurpose(chain)) return [];
    const everywhere: Box = {
      left: Number.NEGATIVE_INFINITY,
      right: Number.POSITIVE_INFINITY,
      top: Number.NEGATIVE_INFINITY,
      bottom: Number.POSITIVE_INFINITY,
    };
    const ellipsized = { ...everywhere };
    const frames: Record<Axis, Frame[]> = { x: [], y: [] };
    let sticky: Element | null = null;
    for (const clipper of chain) {
      for (const axis of ["x", "y"] as const) {
        if (!clipsOn(clipper, axis)) continue;
        const shows = spanOf(paddingBox(clipper), axis);
        if (scrollsOn(clipper, axis)) {
          const travel = travelIn(clipper, shows, sticky, axis);
          frames[axis].push({ shows, travel });
        } else if (marksItsCut(clipper, element, axis)) {
          const [start, end] = sides[axis];
          ellipsized[start] = Math.max(ellipsized[start], shows[0]);
          ellipsized[end] = Math.min(ellipsized[end], shows[1]);
        } else {
          frames[axis].push({ shows });
        }
      }
      if (styleOf(clipper).position === "sticky") sticky = clipper;
      else if (clips(clipper) && styleOf(clipper).overflowX !== "clip") {
        sticky = null;
      }
    }
    frames.x.push({ shows: [0, viewportWidth] });
    const pinned = styleOf(chain.at(-1) ?? element).position === "fixed";
    const page = document.scrollingElement;
    const shows: Span = [0, viewportHeight];
    if (pinned || (!pageScrollsDown && !behindAModal(element))) {
      frames.y.push({ shows });
    } else if (pageScrollsDown && page !== null) {
      frames.y.push({ shows, travel: travelIn(page, shows, sticky, "y") });
    }
    const reachOf = (line: Box, axis: Axis) => {
      let [start, end] = spanOf(line, axis);
      let needed = end - start;
      for (const { shows, travel } of frames[axis]) {
        if (travel) needed = Math.min(needed, shows[1] - shows[0]);
        start = Math.max(start - (travel?.[0] ?? 0), shows[0] - rounding);
        end = Math.min(end + (travel?.[1] ?? 0), shows[1] + rounding);
        if (end - start < needed) return { start, end, whole: false };
      }
      return { start, end, whole: true };
    };
    const emSize = Number.parseFloat(styleOf(element).fontSize);
    const cut = lines.find((line) => {
      const middle = (line.top + line.bottom) / 2;
      const half = Math.min(emSize, line.height) / 2;
      const shown = {
        left: Math.max(line.left, ellipsized.left),
        right: Math.min(line.right, ellipsized.right),
        top: Math.max(middle - half, ellipsized.top),
        bottom: Math.min(middle + half, ellipsized.bottom),
      };
      return (
        shown.left < shown.right &&
        shown.top < shown.bottom &&
        !(reachOf(shown, "x").whole && reachOf(shown, "y").whole)
      );
    });
    if (cut === undefined) return [];
    const at = (from: number, to: number) =>
      from < to ? `${Math.round(from)} to ${Math.round(to)}` : "nowhere";
    const x = reachOf(cut, "x");
    const y = reachOf(cut, "y");
    return [
      described(
        element,
        `a line spans x ${at(cut.left, cut.right)}, y ${at(cut.top, cut.bottom)} but only x ${at(x.start, x.end)}, y ${at(y.start, y.end)} can show`,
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
    "no text is cut off by its own box, a clipping ancestor or the viewport":
      cutText,
  };
}
