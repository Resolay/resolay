const mutation = {};
const options = {
  acceptStale: false,
  refreshEarly: false,
  undoRacesArchive: false,
  ...mutation,
};
const all = 3;
let asked = 0;
let pending = 0;
let archived = 0;
let undoAsked = 0;
let undoWaiting = 0;
let undoRunning = 0;
let shown = all;
let version = 0;
let readAt = -1;
let snapshot = all;
let drains = 0;
let refreshes = 0;
let undoRaced = false;

const busy = () => pending | undoWaiting | undoRunning;

export const enqueue = (item: 0 | 1) => {
  const bit = 1 << item;
  if (asked & bit) return;
  asked |= bit;
  pending |= bit;
  version += 1;
  shown &= ~bit;
};
export const settle = (item: 0 | 1, saved: boolean) => {
  const bit = 1 << item;
  if (!(pending & bit)) return;
  pending &= ~bit;
  if (saved) archived |= bit;
  version += 1;
  shown = all & ~(archived | pending);
  if (busy() === 0) drains += 1;
  if (busy() === 0 || options.refreshEarly) refreshes += 1;
};
export const requestUndo = (item: 0 | 1) => {
  const bit = 1 << item;
  if (!(asked & bit) || undoAsked & bit) return;
  undoAsked |= bit;
  if (pending & bit) {
    if (options.undoRacesArchive) undoRaced = true;
    else undoWaiting |= bit;
  } else if (archived & bit) {
    undoRunning |= bit;
  }
};
export const finishUndo = (item: 0 | 1) => {
  const bit = 1 << item;
  if (undoWaiting & bit) {
    if (pending & bit) return;
    undoWaiting &= ~bit;
    if (archived & bit) {
      undoRunning |= bit;
      return;
    }
    if (busy() === 0) {
      drains += 1;
      refreshes += 1;
    }
    return;
  }
  if (!(undoRunning & bit)) return;
  undoRunning &= ~bit;
  archived &= ~bit;
  version += 1;
  shown = all & ~(archived | pending);
  if (busy() === 0) {
    drains += 1;
    refreshes += 1;
  }
};
export const startRead = () => {
  if (readAt !== -1) return;
  readAt = version;
  snapshot = all & ~archived;
};
export const answerRead = () => {
  if (readAt === -1) return;
  if (readAt === version || options.acceptStale) shown = snapshot & ~pending;
  readAt = -1;
};

export const visibleRowsMatchWrites = () =>
  shown === (all & ~(archived | pending));
export const oneRefreshPerDrain = () => refreshes === drains;
export const undoWaitsForArchive = () => !undoRaced;
