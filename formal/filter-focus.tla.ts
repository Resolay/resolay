const mutation = {};
const options = { focusOnEscape: true, ...mutation };
let menu = "open";
let focus = "menu";

export const removeRow = () => {
  if (menu === "open") menu = "row gone";
};
export const pressEscape = () => {
  if (menu !== "row gone") return;
  menu = "closing";
  focus = options.focusOnEscape ? "filter" : "body";
};
export const settleList = () => {
  if (focus === "body") focus = "another row";
};
export const closeMenu = () => {
  if (menu !== "closing") return;
  menu = "closed";
  if (focus === "body") focus = "filter";
};
export const closedMenuReturnsFocus = () =>
  menu !== "closed" || focus === "filter";
