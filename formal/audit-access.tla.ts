const mutation = {};
const options = { queueReturn: true, ...mutation };
let access = false;
let showingLog = false;
let pending = "none";
let queued = false;
let returned = false;

export const checkWhileDenied = () => {
  if (!access && pending === "none") pending = "denial";
};
export const restoreAccess = () => {
  access = true;
};
export const returnToPage = () => {
  if (!access || showingLog) return;
  returned = true;
  if (pending === "none") pending = "allowed";
  else if (options.queueReturn) queued = true;
};
export const finishRead = () => {
  if (pending === "none") return;
  if (pending === "allowed") showingLog = true;
  pending = queued && !showingLog ? "allowed" : "none";
  queued = false;
};
export const returnRevalidatesAccess = () =>
  !returned || pending !== "none" || showingLog;
