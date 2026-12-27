const mutation = {};
const options = { readVersionInTurn: true, ...mutation };

let saved = 0;
let shown = 0;
let chosen = 0;
let reading = -1;
let version = -1;
let usedStaleVersion = false;
const queued: number[] = [];

export const choose = () => {
  if (chosen === 2) return;
  chosen += 1;
  queued.push(shown);
};

export const beginWrite = () => {
  if (version >= 0) return;
  const selected = queued.shift();
  if (selected !== undefined)
    version = options.readVersionInTurn ? shown : selected;
};

export const finishWrite = () => {
  if (version < 0) return;
  if (version === saved) {
    saved += 1;
    shown = saved;
  } else usedStaleVersion = true;
  version = -1;
};

export const beginRead = () => {
  if (reading < 0) reading = saved;
};

export const finishRead = () => {
  if (reading < 0) return;
  shown = Math.max(shown, reading);
  reading = -1;
};

export const picksUseLatestSave = () => !usedStaleVersion;
