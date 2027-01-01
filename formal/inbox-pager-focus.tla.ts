const mutation = {};
const options = { nativeDisabled: false, ...mutation };

let archived = "none";
let received = false;
let visible = ["first", "middle", "last"];
let chosen = "next";
let focus = "next";
let attempt = "none";
let route = "middle";

function neighbor(side: "previous" | "next") {
  const index = visible.indexOf("middle");
  return visible[side === "previous" ? index - 1 : index + 1];
}

export const moveFocus = (target: "previous" | "next" | "other") => {
  if (route !== "middle" || (target !== "other" && !neighbor(target))) return;
  chosen = target;
  focus = target;
};

export const archiveNeighbor = (side: "previous" | "next") => {
  if (route !== "middle" || archived !== "none") return;
  archived = side;
};

export const receiveList = () => {
  if (archived === "none" || received) return;
  received = true;
  visible = archived === "next" ? visible.slice(0, -1) : visible.slice(1);
  if (options.nativeDisabled && route === "middle" && focus === archived)
    focus = "body";
};

function go(target: string | undefined) {
  route = target ?? "inbox";
}

export const activate = (side: "previous" | "next") => {
  if (route !== "middle") return;
  attempt = received && archived === side ? "blocked" : side;
  const target = neighbor(side);
  if (target) go(target);
};

export const pagerRespectsFocusAndDestination = () => {
  if (attempt === "none" || attempt === "blocked")
    return route === "middle" && focus === chosen;
  return route === (attempt === "previous" ? "first" : "last");
};
