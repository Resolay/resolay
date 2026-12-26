const mutation = {};
const options = { matchVersion: true, ...mutation };

const shown = 1;
let version = shown;
let archived = false;
let others = 0;
let changedSince = false;
let stored = 0;
let receipt = 0;
let step: "send" | "retry" | "done" = "send";
let changeLost = false;

export const changeByOther = (kind: "archive" | "restore" | "edit") => {
  if (others === 2 || (kind === "archive" && archived)) return;
  if (kind === "restore" && !archived) return;
  others += 1;
  version += 1;
  changedSince = true;
  if (kind !== "edit") archived = kind === "archive";
};

function archive() {
  if (stored || version !== shown) return;
  archived = true;
  version += 1;
  changedSince = false;
  stored = version;
}

export const send = (answerLost: boolean) => {
  if (step !== "send") return;
  archive();
  if (!answerLost) receipt = stored;
  step = answerLost ? "retry" : "done";
};

export const retry = () => {
  if (step !== "retry") return;
  archive();
  receipt = stored;
  step = "done";
};

export const undo = () => {
  if (!receipt) return;
  const same = version === receipt;
  receipt = 0;
  if (!same && options.matchVersion) return;
  changeLost ||= changedSince;
  archived = false;
  version += 1;
};

export const othersChangesStay = () => !changeLost;
