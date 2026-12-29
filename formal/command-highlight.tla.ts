const mutation = {};
const options = { keepCleared: true, ...mutation };

type Entry = "team" | "task" | "page";
let chosen: Entry | "default" | "none" = "default";
let team = true;
let tasks = false;
let needsChoice = false;

function entries(): Entry[] {
  return [
    ...(tasks ? (["task"] as const) : []),
    ...(team ? (["team"] as const) : []),
    "page",
  ];
}

function active(): Entry | "none" {
  const listed = entries();
  if (chosen === "default") return listed[0] ?? "none";
  return chosen !== "none" && listed.includes(chosen) ? chosen : "none";
}

export const receiveTasks = () => {
  tasks = true;
  if (!options.keepCleared && chosen === "none") chosen = "default";
};

export const loseTeam = () => {
  if (!team) return;
  needsChoice = active() === "team";
  team = false;
  if (needsChoice) chosen = "none";
};

export const typeQuery = () => {
  tasks = false;
  chosen = "default";
  needsChoice = false;
};

export const pressArrow = () => {
  const listed = entries();
  const index = listed.findIndex((entry) => entry === active());
  chosen = listed[(index + 1) % listed.length] ?? "none";
  needsChoice = false;
};

export const lostHighlightStaysCleared = () =>
  !needsChoice || active() === "none";
