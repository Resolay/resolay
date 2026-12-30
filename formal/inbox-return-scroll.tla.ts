const mutation = {};
const options = { captureOnOpen: true, ...mutation };

let phase = "inbox";
let position = 0;
let noticed = 0;
let saved = 0;
let openedAt = 0;

export const scrollInbox = () => {
  if (phase === "inbox") position = 1;
};
export const noticeScroll = () => {
  if (phase === "inbox") noticed = position;
};
export const openTask = () => {
  if (phase !== "inbox") return;
  openedAt = position;
  saved = options.captureOnOpen ? position : noticed;
  phase = "task";
  position = 0;
};
export const returnToInbox = () => {
  if (phase !== "task") return;
  phase = "returned";
  position = saved;
};
export const restoresInboxPosition = () =>
  phase !== "returned" || position === openedAt;
