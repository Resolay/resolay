type Worker = 0 | 1;

const mutation = {};
const options = {
  skipGeneration: false,
  skipLinks: false,
  repeatFinish: false,
  ...mutation,
};

const selected = [1, 1];
let generation = 1;
let started = false;
let crossing = false;
let remaining = 2;
let finishes = 0;
let stale = false;
let crossed = false;

export const replaceDeletion = () => {
  if (!started) generation = 2;
};

export const restart = (worker: Worker) => {
  selected[worker] = generation;
};

export const addLink = () => {
  if (remaining > 0) crossing = true;
};

export const commitPart = (worker: Worker) => {
  if (finishes > 0 && !options.repeatFinish) return;
  if (selected[worker] !== generation && !options.skipGeneration) return;
  if (selected[worker] !== generation) stale = true;
  if (crossing && !options.skipLinks) return;
  if (!started) {
    started = true;
    return;
  }
  if (crossing) crossed = true;
  if (remaining > 0) remaining--;
  else finishes++;
};

export const currentDeletionOnly = () => !stale;
export const noRemovalAcrossTeams = () => !crossed;
export const finishOnce = () =>
  finishes <= 1 && (finishes === 0 || remaining === 0);
