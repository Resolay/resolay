const mutation = {};
const options = { handleRemoval: true, ...mutation };
let phase = "visible";
let open = true;
let focus = "preview";
let atRemoval = "";
let moved = false;
let afterRemoval = "";

export const pressEscape = () => {
  if (phase !== "visible" || !open) return;
  open = false;
  focus = "trigger";
};

export const focusSearch = () => {
  if (phase !== "visible") return;
  open = false;
  focus = "search";
};

export const blurTrigger = () => {
  if (phase === "visible" && focus === "trigger") focus = "body";
};

export const removeLastUpdate = () => {
  if (phase !== "visible") return;
  phase = "detached";
  atRemoval = focus;
  if (focus === "preview" || focus === "trigger") focus = "body";
  if (options.handleRemoval) open = false;
};

export const focusAnotherProject = () => {
  if (phase !== "detached") return;
  moved = true;
  focus = "another project";
};

export const finishRemoval = () => {
  if (phase !== "detached") return;
  if (
    options.handleRemoval &&
    (atRemoval === "trigger" || atRemoval === "preview") &&
    focus === "body"
  )
    focus = "project link";
  afterRemoval = focus;
  phase = "removed";
};

export const postAgain = () => {
  if (phase !== "removed") return;
  phase = "reposted";
  if (open) focus = "preview";
};

export const latestUpdateFocus = () => {
  if (phase !== "reposted") return true;
  const expected = moved
    ? "another project"
    : atRemoval === "search" || atRemoval === "body"
      ? atRemoval
      : "project link";
  return afterRemoval === expected && focus === expected && !open;
};
