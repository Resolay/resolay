const mutation = {};
const options = { waitForTimeline: false, ...mutation };
let first = "draft";
let refresh = false;
let second = "draft";
let pressed = false;

export const sendFirst = () => {
  if (first === "draft") first = "sending";
};

export const confirmFirst = () => {
  if (first !== "sending") return;
  first = "saved";
  refresh = true;
};

export const receiveTimeline = () => {
  refresh = false;
};

export const sendSecond = () => {
  if (first !== "saved" || pressed) return;
  pressed = true;
  if (!options.waitForTimeline || !refresh) second = "sending";
};

export const secondCommentCanSend = () => !pressed || second === "sending";
