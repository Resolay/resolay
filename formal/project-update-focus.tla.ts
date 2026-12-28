const mutation = {};
const options = { focusAfterClose: false, ...mutation };
let phase = "open";
let focus = "dialog";

export const submit = () => {
  if (phase === "open") phase = "waiting";
};
export const close = () => {
  if (phase !== "waiting") return;
  phase = "dismissed";
  focus = "trigger";
};
export const move = () => {
  if (phase === "dismissed") focus = "elsewhere";
};
export const answer = () => {
  if (phase === "waiting") {
    phase = "saved";
    focus = "update";
  } else if (phase === "dismissed") {
    phase = "late";
    if (options.focusAfterClose) focus = "update";
  }
};
export const lateAnswerPreservesFocus = () =>
  phase !== "late" || focus !== "update";
