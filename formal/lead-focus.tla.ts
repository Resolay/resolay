const mutation = {};
const options = { focusOnArrival: true, keepMovedFocus: true, ...mutation };
let menu = "closed";
let focus = "trigger";
let people = "loading";
let moved = false;

export const openMenu = () => {
  if (menu !== "closed") return;
  menu = "open";
  moved = false;
  focus = people === "loaded" ? "lead" : "menu";
};
export const pressArrow = () => {
  if (menu !== "open") return;
  moved = true;
  focus = "no lead";
};
export const arrivePeople = () => {
  if (people !== "loading") return;
  people = "loaded";
  if (menu !== "open") return;
  if (moved) {
    if (!options.keepMovedFocus) focus = "lead";
  } else if (focus === "menu" && options.focusOnArrival) {
    focus = "lead";
  }
};
export const closeMenu = () => {
  if (menu !== "open") return;
  menu = "closed";
  moved = false;
  focus = "trigger";
};
export const currentLeadFocus = () => {
  if (menu === "closed") return focus === "trigger";
  if (people === "loaded") return focus === (moved ? "no lead" : "lead");
  return true;
};
