const mutation = {};
const options = { readLatestEntry: true, ...mutation };

let key = 2;
let marker = 0;
let draft = "saved";
let display = "board";
let path = "view";
let session = 1;
let listening = true;
let save = "pending";
let fromSavedEntry = true;
let expected = "";

const entry = () => `${key} ${path} ${display} ${draft}`;
const carriesSave = () => key === 2 || marker === 2;

function visit(nextKey: number, nextPath: string, nextDraft: string) {
  if (save !== "pending") return;
  key = nextKey;
  marker = 0;
  path = nextPath;
  draft = nextDraft;
  display = "board";
  fromSavedEntry = nextKey === 2;
}

function answer(result: string) {
  const clears =
    result === "saved" && fromSavedEntry && listening && session === 1;
  expected = clears ? `0 ${path} ${display} none` : entry();
  save = result;
}

export const chooseDisplay = () => {
  if (save !== "pending" || path !== "view") return;
  marker = listening && carriesSave() ? 2 : 0;
  key = 3;
  display = display === "board" ? "list" : "board";
};
export const backToSavedEntry = () => visit(2, "view", "saved");
export const backToSameAddress = () => visit(1, "view", "saved");
export const openNewerFilter = () => visit(4, "view", "newer");
export const openTask = () => visit(5, "task", "none");

export const finishOpeningTask = () => {
  if (save === "pending" && path === "task") listening = false;
};

export const replaceSession = () => {
  if (save === "pending") session = 2;
};

export const refuseSave = () => {
  if (save === "pending") answer("refused");
};

export const finishSave = () => {
  if (save !== "pending") return;
  answer("saved");
  if (!listening) return;
  if (options.readLatestEntry) {
    if (session !== 1 || path !== "view") return;
    if (!carriesSave() || draft !== "saved") return;
  } else {
    path = "view";
    display = "board";
  }
  key = 0;
  marker = 0;
  draft = "none";
};

export const saveClearsOnlyItsDraft = () =>
  save === "pending" || entry() === expected;
