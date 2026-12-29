const mutation = {};
const options = {
  keepNewerRows: true,
  skipBatchEvents: true,
  readCurrentRows: true,
  ...mutation,
};
let seq = 0;
let fanout = 0;
let checked = 0;
let through = 0;
let started = false;
let teammate = 0;
const saved = [0, 0];
const answers = [0, 0];
const shown = [0, 0];
let before: number[] | null = null;
let reading: number[] | null = null;
let refreshed = false;
let repeated = false;
let wentBack = false;

function show(index: number, version: number) {
  if (version < shown[index]) {
    if (options.keepNewerRows) return;
    wentBack = true;
  }
  shown[index] = version;
}

export const startOldRead = () => {
  if (!started) before = [...saved];
};
export const startBatch = () => {
  started = true;
};
export const commitTask = (index: 0 | 1) => {
  if (!started || answers[index]) return;
  saved[index] = answers[index] = ++seq;
};
export const answerTask = (index: 0 | 1) => {
  const answer = answers[index];
  if (answer <= 0) return;
  show(index, answer);
  answers[index] = -answer;
};
export const answerOldRead = () => {
  if (!before) return;
  before.forEach((version, index) => {
    show(index, version);
  });
  before = null;
};
export const teammateChangesTask = () => {
  if (!started || !answers[0] || teammate) return;
  teammate = saved[0] = ++seq;
};
export const startFinalRead = () => {
  if (through || answers.some((answer) => answer >= 0)) return;
  through = seq;
  reading = options.readCurrentRows ? [...saved] : answers.map(Math.abs);
};
export const answerFinalRead = () => {
  if (!reading) return;
  reading.forEach((version, index) => {
    show(index, version);
  });
  reading = null;
  refreshed = true;
};
export const fanOut = () => {
  if (fanout < seq) fanout++;
};
export const poll = () => {
  if (!refreshed || seq <= checked) return;
  if (seq <= through && !options.skipBatchEvents) repeated = true;
  checked = fanout;
};

export const rowsDoNotGoBack = () => !wentBack;
export const batchIsReadOnce = () => !repeated;
export const batchReadSeesTeammate = () =>
  !refreshed || teammate > through || shown[0] >= teammate;
