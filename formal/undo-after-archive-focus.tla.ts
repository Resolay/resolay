const mutation = {};
const options = { checkFocus: true, ...mutation };

let archiveFinished = false;
let undo = "idle";
let focus = "body";

export const startUndo = () => {
  if (undo !== "idle") return;
  undo = "pending";
  focus = "body";
};

export const finishArchive = () => {
  if (archiveFinished) return;
  archiveFinished = true;
  if (focus === "body" && (!options.checkFocus || undo === "idle"))
    focus = "listTab";
};

export const finishUndo = () => {
  if (undo !== "pending") return;
  undo = "finished";
  if (focus === "body") focus = "restored";
};

export const undoRestoresFocus = () =>
  undo !== "finished" || focus === "restored";
