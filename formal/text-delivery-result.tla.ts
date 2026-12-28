const mutation = {};
const options = { keepUncertainty: true, ...mutation };

let state = "ready";
let earlierAttempt = false;
let stored = false;
let accessible = true;
let result = "";

export const send = () => {
  if (state !== "ready" && state !== "waiting") return;
  earlierAttempt = state === "waiting";
  state = "sending";
};

export const store = () => {
  if (state !== "sending" || !accessible) return;
  stored = true;
  state = "answering";
};

export const loseAnswer = () => {
  if (state === "sending" || state === "answering") state = "waiting";
};

export const loseAccess = () => {
  accessible = false;
};

export const refuse = () => {
  if (state !== "sending" || accessible) return;
  state = "stopped";
  result = earlierAttempt && options.keepUncertainty ? "uncertain" : "not sent";
};

export const aStoredTextIsNeverCalledUnsent = () =>
  result !== "not sent" || !stored;
