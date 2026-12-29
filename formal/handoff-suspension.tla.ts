const mutation = {};
const options = { readBeforeLock: false, ...mutation };

let suspension: "active" | "held" | "committed" = "active";
let giveBack: "idle" | "requested" | "held" | "committed" = "idle";
let sawSuspended = false;
let assigneePresent = true;
let delegatePresent = true;
let firstCommit: "none" | "suspension" | "return" = "none";

export const requestReturn = () => {
  if (giveBack !== "idle") return;
  giveBack = "requested";
  if (options.readBeforeLock) sawSuspended = suspension === "committed";
};

export const holdReturn = () => {
  if (giveBack !== "requested" || suspension === "held") return;
  giveBack = "held";
  if (!options.readBeforeLock) sawSuspended = suspension === "committed";
};

export const commitReturn = () => {
  if (giveBack !== "held") return;
  giveBack = "committed";
  assigneePresent = !sawSuspended;
  delegatePresent = false;
  if (firstCommit === "none") firstCommit = "return";
};

export const holdSuspension = () => {
  if (suspension !== "active" || giveBack === "held") return;
  suspension = "held";
};

export const commitSuspension = () => {
  if (suspension !== "held") return;
  suspension = "committed";
  if (firstCommit === "none") firstCommit = "suspension";
};

export const returnUsesCommittedSuspension = () =>
  giveBack !== "committed" ||
  (!delegatePresent && assigneePresent === (firstCommit === "return"));
