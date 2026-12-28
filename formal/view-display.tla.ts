const mutation = {};
const options = { cancelRead: true, observeOnRender: true, ...mutation };

let stored = "list";
let shown = "list";
let reading = "";
let cached = "list";
let observed = "list";
let confirmed = false;

export const beginRead = () => {
  if (!reading) reading = stored;
};

export const finishRead = () => {
  if (!reading) return;
  shown = reading;
  cached = reading;
  reading = "";
};

export const saveBoard = () => {
  stored = "board";
  shown = "board";
};

export const publishSave = () => {
  if (confirmed || stored !== "board") return;
  if (options.cancelRead) reading = "";
  cached = stored;
};

export const observeView = () => {
  observed = cached;
};

export const confirmSave = () => {
  if (confirmed || cached !== "board") return;
  shown = options.observeOnRender ? cached : observed;
  confirmed = true;
};

export const confirmedBoardStays = () => !confirmed || shown === "board";
