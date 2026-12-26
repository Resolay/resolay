type Comment = { text: number; at: number };
type Save = { seen: Comment; found: number };

const mutation = {};
const saveOptions = { readUnderLock: true, laterThanLast: true, ...mutation };

let clock = 0;
let comment: Comment = { text: 0, at: 0 };
const tabs: [Comment, Comment] = [
  { text: 0, at: 0 },
  { text: 0, at: 0 },
];
const saves: [Save | null, Save | null] = [null, null];
let holder: 0 | 1 | null = null;
let saved = 0;
let unseenTextLost = false;

export const passMillisecond = () => {
  if (clock < 2) clock += 1;
};

export const showComment = (tab: 0 | 1) => {
  if (!saves[tab]) tabs[tab] = { ...comment };
};

export const requestSave = (tab: 0 | 1) => {
  if (saves[tab] || saved === 3) return;
  saves[tab] = { seen: { ...tabs[tab] }, found: comment.at };
};

export const lockComment = (tab: 0 | 1) => {
  const save = saves[tab];
  if (!save || holder !== null) return;
  holder = tab;
  if (saveOptions.readUnderLock) saves[tab] = { ...save, found: comment.at };
};

export const commitSave = () => {
  if (holder === null) return;
  const save = saves[holder];
  if (save && save.found === save.seen.at) {
    unseenTextLost ||= comment.text !== save.seen.text;
    saved += 1;
    const next = saveOptions.laterThanLast ? comment.at + 1 : 0;
    comment = { text: saved, at: Math.max(clock, next) };
  }
  saves[holder] = null;
  holder = null;
};

export const unseenTextStays = () => !unseenTextLost;
