const mutation = {};
const options = { clearOnEscape: false, ...mutation };

let focus = "start";
let owner = "none";
let marker = false;
let directoryReady = false;
let detail = "idle";
let save = "idle";
let moves = 0;

function reconcile() {
  if (!marker || !directoryReady || detail === "pending" || save !== "idle")
    return;
  marker = false;
  if (detail !== "added") return;
  if (focus === "menu") focus = "body";
  if (focus === "body") {
    focus = "remove";
    moves++;
  }
}

export const refresh = (from: "menu" | "add") => {
  if (focus !== "start") return;
  owner = "picker";
  marker = true;
  focus = from === "add" ? "body" : "menu";
  detail = "pending";
};

export const saveTitle = (from: "menu" | "title") => {
  if (focus !== "start") return;
  directoryReady = true;
  save = "pending";
  focus = from;
  owner = from === "menu" ? "picker" : "none";
  marker = focus === "menu";
};

export const tabToAdd = () => {
  if (focus !== "title") return;
  focus = "add";
  owner = "picker";
  marker = true;
};

export const pressEscape = () => {
  if (focus !== "menu") return;
  focus = directoryReady && detail !== "added" ? "add" : "body";
  if (options.clearOnEscape && !directoryReady && detail === "pending")
    marker = false;
};

export const conflict412 = () => {
  if (save !== "pending" || focus === "title") return;
  save = "retry";
  detail = "pending";
};

export const receiveDirectory = () => {
  if (directoryReady || focus === "start") return;
  directoryReady = true;
  reconcile();
};

export const receiveDetail = (added: boolean) => {
  if (detail !== "pending") return;
  if (!added && (save !== "idle" || focus !== "body")) return;
  detail = added ? "added" : "unchanged";
  if (added && focus === "add") focus = "body";
  reconcile();
};

export const finishRetry = () => {
  if (save !== "retry" || detail !== "added") return;
  save = "idle";
  reconcile();
};

export const transfer = () => {
  if (owner !== "picker" || moves !== 0) return;
  focus = "other";
  owner = "other";
  marker = false;
};

export const blurOther = () => {
  if (focus !== "other") return;
  focus = "body";
  owner = "body";
};

export const laterAdd = () => {
  if (!directoryReady || detail !== "unchanged" || focus !== "body") return;
  owner = "body";
  detail = "added";
  reconcile();
};

export const teamPickerFocus = () => {
  if (owner === "other" || owner === "body")
    return focus === owner && moves === 0;
  if (directoryReady && detail === "added" && save === "idle")
    return focus === "remove" && moves === 1 && !marker;
  return moves === 0 && focus !== "remove";
};
