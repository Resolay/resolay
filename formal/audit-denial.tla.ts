const mutation = {};
const options = { applyOnce: true, ...mutation };
let denied = false;
let earlierCheckFinished = false;
let filterRead = "none";

export const receiveDenial = () => {
  denied = true;
};
export const requestAnotherFilter = () => {
  if (denied && filterRead === "none") filterRead = "pending";
};
export const finishEarlierCheck = () => {
  if (!denied || earlierCheckFinished) return;
  earlierCheckFinished = true;
  if (!options.applyOnce && filterRead === "pending") filterRead = "canceled";
};
export const finishFilterRead = () => {
  if (filterRead === "pending") filterRead = "visible";
};
export const newerFilterReadCanFinish = () => filterRead !== "canceled";
