const mutation = {};
const options = { cancelRead: true, ...mutation };

let stored = "list";
let shown = "list";
let reading = "";
let confirmed = false;

export const beginRead = () => {
  if (!reading) reading = stored;
};

export const finishRead = () => {
  if (!reading) return;
  shown = reading;
  reading = "";
};

export const saveBoard = () => {
  stored = "board";
};

export const confirmSave = () => {
  if (confirmed || stored !== "board") return;
  if (options.cancelRead) reading = "";
  shown = stored;
  confirmed = true;
};

export const confirmedBoardStays = () => !confirmed || shown === "board";
