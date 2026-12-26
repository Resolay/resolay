type Row = 0 | 1;
type Read = { rows: readonly Row[]; answers: number[] };

const mutation = {};
const followOptions = {
  repeatOldReads: true,
  keepCurrentReads: true,
  readOldListsWhole: true,
  ...mutation,
};

const everyRow = [0, 1] as const;
const changes: Row[] = [];
let answered: number | null = null;
let known = 0;
let needed = 0;
let began = -1;
let shown = [0, 0];
let read: Read | null = { rows: everyRow, answers: [] };
let currentReadStopped = false;

const changesOf = (row: Row, until = changes.length) =>
  changes.slice(0, until).filter((changed) => changed === row).length;

export const changeByOther = (row: Row) => {
  if (changes.length < 2) changes.push(row);
};

export const answerQuestion = () => {
  if (answered === null) answered = changes.length;
};

export const answerRow = () => {
  const row = read?.rows[read.answers.length];
  if (read && row !== undefined) read.answers.push(changesOf(row));
};

export const finishRead = () => {
  if (read?.answers.length !== read?.rows.length || !read) return;
  const next = [...shown];
  for (const [index, row] of read.rows.entries()) {
    next[row] = read.answers[index] ?? 0;
  }
  shown = next;
  read = null;
};

function startRead(rows: readonly Row[]) {
  currentReadStopped ||= read !== null && began >= needed;
  read = { rows, answers: [] };
  began = known;
}

export const followAnswer = () => {
  if (answered === null) return;
  const touched = everyRow.filter((row) =>
    changes.slice(known, answered ?? 0).includes(row),
  );
  const old = followOptions.repeatOldReads && began < needed;
  known = answered;
  answered = null;
  if (touched.length > 0) {
    needed = known;
    const whole = old && followOptions.readOldListsWhole;
    if (!read) startRead(whole ? everyRow : touched);
  } else if (old || (read && !followOptions.keepCurrentReads)) {
    startRead(everyRow);
  }
};

const settled = () =>
  !read && (began >= needed || !followOptions.repeatOldReads);

export const settledListShowsKnownChanges = () =>
  !settled() ||
  everyRow.every((row) => (shown[row] ?? 0) >= changesOf(row, known));

export const currentReadIsNotStopped = () => !currentReadStopped;
