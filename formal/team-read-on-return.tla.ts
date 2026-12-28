const mutation = {};
const options = { replacePendingRead: true, ...mutation };
type Read = "idle" | "pending" | "cancelled" | "answered";
let earlier: Read = "idle";
let later: Read = "idle";
let changed = false;
let returned = false;
let currentRow = false;

export const startEarlierRead = () => {
  if (!changed && earlier === "idle") earlier = "pending";
};

export const changeTask = () => {
  changed = true;
};

export const returnToTeam = () => {
  if (!changed || returned) return;
  returned = true;
  if (earlier === "pending" && !options.replacePendingRead) return;
  if (earlier === "pending") earlier = "cancelled";
  later = "pending";
};

export const answerEarlierRead = () => {
  if (earlier === "pending" || earlier === "cancelled") earlier = "answered";
};

export const answerLaterRead = () => {
  if (later !== "pending") return;
  later = "answered";
  currentRow = true;
};

export const returnShowsTheCurrentRow = () =>
  !returned || earlier === "pending" || later === "pending" || currentRow;
