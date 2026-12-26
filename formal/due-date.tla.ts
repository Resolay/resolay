const mutation = {};
const options = { compareOpeningDate: true, ...mutation };

let stored = 0;
let seen = 0;
let opening = -1;
let expected = -1;
let submitted = false;
let changedElsewhere = false;
let overwritten = false;

export const openDate = () => {
  if (opening === -1) opening = seen;
};

export const changeElsewhere = () => {
  if (opening === -1 || changedElsewhere) return;
  changedElsewhere = true;
  stored = 2;
};

export const readLatest = () => {
  seen = stored;
};

export const submitDate = () => {
  if (opening === -1 || submitted) return;
  submitted = true;
  if (!options.compareOpeningDate || seen === opening || seen === 1)
    expected = seen;
};

export const commitDate = () => {
  if (expected === -1) return;
  if (stored === expected) {
    overwritten = stored !== opening && stored !== 1;
    stored = 1;
  }
  expected = -1;
};

export const newerDateIsPreserved = () => !overwritten;
