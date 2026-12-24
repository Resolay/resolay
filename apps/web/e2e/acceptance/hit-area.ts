export type ControlHit = {
  kind: "checkbox" | "radio" | "switch" | "icon button" | "text button";
  state: "enabled" | "disabled";
  name: string;
  width: number;
  height: number;
  takesClickAtCenter: boolean;
};

export const smallestHitArea = 24;

export function controlHits(): ControlHit[] {
  const step = 0.5;
  const furthest = 40;

  function takesClickAt(control: HTMLElement, x: number, y: number): boolean {
    const hit = document.elementFromPoint(x, y);
    const labels =
      control instanceof HTMLInputElement ? [...(control.labels ?? [])] : [];
    return [control, ...labels].some((area) => area.contains(hit));
  }

  function kindOf(control: HTMLElement): ControlHit["kind"] {
    const role = control.getAttribute("role") ?? control.getAttribute("type");
    if (role === "switch") return "switch";
    if (role?.endsWith("checkbox")) return "checkbox";
    if (role?.endsWith("radio")) return "radio";
    return /[\p{L}\p{N}]/u.test(control.textContent)
      ? "text button"
      : "icon button";
  }

  function hitOf(control: HTMLElement): ControlHit {
    control.scrollIntoView({ block: "center", inline: "center" });
    const box = control.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    const reach = (right: number, down: number) => {
      let distance = 0;
      while (
        distance < furthest &&
        takesClickAt(
          control,
          x + right * (distance + step),
          y + down * (distance + step),
        )
      )
        distance += step;
      return distance;
    };
    const takesClickAtCenter = takesClickAt(control, x, y);
    return {
      kind: kindOf(control),
      state: control.matches(":disabled") ? "disabled" : "enabled",
      name:
        control.getAttribute("aria-label") ??
        (control.closest("label, li") ?? control).textContent.trim(),
      width: takesClickAtCenter ? reach(-1, 0) + reach(1, 0) + step : 0,
      height: takesClickAtCenter ? reach(0, -1) + reach(0, 1) + step : 0,
      takesClickAtCenter,
    };
  }

  const reachable = document.querySelector("[role=menu]") ?? document;
  return [
    ...reachable.querySelectorAll<HTMLElement>(
      "input:is([type=checkbox], [type=radio]), button, [role=menuitemcheckbox], [role=menuitemradio]",
    ),
  ]
    .filter(
      (control) =>
        control.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
        }) && control.closest("[aria-hidden=true], [inert]") === null,
    )
    .map(hitOf);
}
