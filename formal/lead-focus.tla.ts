const mutation = {};
const options = { focusOnArrival: true, ...mutation };
let menu = "closed";
let focus = "trigger";
let people = "loading";

export const openMenu = () => {
  if (menu !== "closed") return;
  menu = "open";
  focus = people === "loaded" ? "lead" : "menu";
};
export const pressArrow = () => {
  if (menu === "open" && focus === "menu") focus = "no lead";
};
export const arrivePeople = () => {
  if (people !== "loading") return;
  people = "loaded";
  if (menu === "open" && focus === "menu" && options.focusOnArrival)
    focus = "lead";
};
export const closeMenu = () => {
  if (menu !== "open") return;
  menu = "closed";
  focus = "trigger";
};
export const currentLeadFocus = () =>
  menu !== "open" ||
  people !== "loaded" ||
  focus === "lead" ||
  focus === "no lead";
