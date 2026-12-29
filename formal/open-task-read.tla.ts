const mutation = {};
const options = {
  serialize: true,
  clearFailure: true,
  cap: true,
  pauseChanges: true,
  ...mutation,
};
let head = 0;
let shown = 0;
let attempted = -1;
let confirmed = -1;
let failed = false;
let focused = true;
let changing = false;
let onPage = true;
let readDuringChange = false;
let pending: number[] = [];
let readBeyondShown = false;
let duplicateSuccess = false;

export const arrive = () => {
  if (head < 3) head += 1;
};
export const show = () => {
  shown = head;
};
export const leave = () => {
  focused = false;
};
export const returnToPage = () => {
  focused = true;
  if (failed) attempted = confirmed;
  failed = false;
};
export const startChange = () => {
  if (onPage && !changing) changing = true;
};
export const finishChange = (ok: boolean) => {
  if (!changing) return;
  changing = false;
  if (ok) onPage = false;
};
export const send = () => {
  if (
    !focused ||
    !onPage ||
    (options.pauseChanges && changing) ||
    shown <= attempted ||
    (options.serialize && pending.length)
  )
    return;
  readDuringChange ||= changing;
  const selected = options.cap ? shown : head;
  duplicateSuccess ||= selected <= confirmed;
  attempted = selected;
  if (options.clearFailure) failed = false;
  pending = [...pending, selected];
  readBeyondShown ||= selected > shown;
};
export const settle = (ok: boolean) => {
  if (!pending.length) return;
  const [seq, ...remaining] = pending;
  pending = remaining;
  if (ok && seq !== undefined) confirmed = seq;
  if (!ok) failed = true;
};
export const oneReadAtATime = () => pending.length <= 1;
export const readOnlyShown = () => !readBeyondShown;

export const successfulReadSentOnce = () => !duplicateSuccess;

export const noReadDuringChange = () => !readDuringChange;
