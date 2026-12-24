type Owner = 0 | 1;
type Lister = 0 | 1;
type List = { app: number; started: number };

const mutation = {};
const githubConnectionOptions = {
  insertOnlyWhenEmpty: true,
  storeListOnlyForItsApp: true,
  storeListOnlyWhenNotOlder: true,
  storeKeyOnlyForItsApp: true,
  ...mutation,
};

let app = 0;
let key = 0;
let created = 0;
const converted: [number, number] = [0, 0];
const answers: ("none" | "connected" | "refused")[] = ["none", "none"];
let clock = 0;
let listedAt = 0;
let newestStored = 0;
let repositories: List | null = null;
const lists: (List | null)[] = [null, null];
let listsLeft = 3;
let pastedFor = 0;
let pastesLeft = 1;
let disconnectsLeft = 1;

export const convertCode = (owner: Owner) => {
  if (answers[owner] !== "none" || converted[owner] !== 0) return;
  if (app !== 0) {
    answers[owner] = "refused";
    return;
  }
  created += 1;
  converted[owner] = created;
};

export const storeConnection = (owner: Owner) => {
  const fresh = converted[owner];
  if (fresh === 0) return;
  converted[owner] = 0;
  if (app !== 0 && githubConnectionOptions.insertOnlyWhenEmpty) {
    answers[owner] = "refused";
    return;
  }
  app = fresh;
  key = fresh;
  listedAt = 0;
  newestStored = 0;
  answers[owner] = "connected";
};

export const disconnect = () => {
  if (app === 0 || disconnectsLeft === 0) return;
  disconnectsLeft -= 1;
  app = 0;
  key = 0;
  listedAt = 0;
  newestStored = 0;
  repositories = null;
};

export const beginList = (lister: Lister) => {
  if (app === 0 || lists[lister] || listsLeft === 0) return;
  listsLeft -= 1;
  clock += 1;
  lists[lister] = { app, started: clock };
};

export const storeList = (lister: Lister) => {
  const list = lists[lister];
  if (!list) return;
  lists[lister] = null;
  if (app === 0) return;
  if (githubConnectionOptions.storeListOnlyForItsApp && list.app !== app) {
    return;
  }
  if (
    githubConnectionOptions.storeListOnlyWhenNotOlder &&
    list.started < listedAt
  ) {
    return;
  }
  listedAt = list.started;
  newestStored = Math.max(newestStored, list.started);
  repositories = list;
};

export const pasteKey = () => {
  if (app === 0 || pastesLeft === 0) return;
  pastesLeft -= 1;
  pastedFor = app;
};

export const storeKey = () => {
  const verifiedFor = pastedFor;
  if (verifiedFor === 0) return;
  pastedFor = 0;
  if (app === 0) return;
  if (githubConnectionOptions.storeKeyOnlyForItsApp && verifiedFor !== app) {
    return;
  }
  key = verifiedFor;
};

export const everyConnectedAnswerHasItsConnection = () =>
  answers.filter((answer) => answer === "connected").length ===
  (app === 0 ? 0 : 1) + (1 - disconnectsLeft);

export const repositoriesBelongToTheConnectedApp = () =>
  repositories === null || repositories.app === app;

export const storedListIsTheNewestStored = () =>
  repositories === null || repositories.started === newestStored;

export const keyBelongsToTheConnectedApp = () => key === app;
