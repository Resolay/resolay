const mutation = {};
const options = { acceptStale: false, refreshEarly: false, ...mutation };
const all = 3;
let asked = 0;
let answered = 0;
let archived = 0;
let shown = all;
let readAt = -1;
let snapshot = all;
let drains = 0;
let refreshes = 0;

const pending = () => (1 << asked) - (1 << answered);

export const enqueue = () => {
  if (asked === 2) return;
  asked += 1;
  shown &= ~pending();
};
export const settle = (saved: boolean) => {
  if (answered === asked) return;
  if (saved) archived |= 1 << answered;
  answered += 1;
  shown = all & ~(archived | pending());
  if (answered === asked) drains += 1;
  if (answered === asked || options.refreshEarly) refreshes += 1;
};
export const startRead = () => {
  if (readAt !== -1) return;
  readAt = asked + answered;
  snapshot = all & ~archived;
};
export const answerRead = () => {
  if (readAt === -1) return;
  if (readAt === asked + answered || options.acceptStale)
    shown = snapshot & ~pending();
  readAt = -1;
};

export const visibleRowsMatchWrites = () =>
  shown === (all & ~(archived | pending()));
export const oneRefreshPerDrain = () => refreshes === drains;
