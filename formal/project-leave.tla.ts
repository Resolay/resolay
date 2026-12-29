const mutation = {};
const options = { checkEntry: true, ...mutation };
let entry = 0;
let started: number | null = null;
let answer = false;
let leftOther = false;

export const beginSave = () => {
  if (started !== null) return;
  started = entry;
};
export const openAnother = () => {
  if (entry === 1) return;
  entry = 1;
};
export const receiveMissing = () => {
  if (started === null || answer) return;
  answer = true;
  if (!options.checkEntry || started === entry) {
    leftOther = started !== entry;
    entry = 2;
  }
};
export const otherPageStaysOpen = () => !leftOther;
