const mutation = {};
const options = { lockGraph: true, ...mutation };

const checked = [false, false];
const canceled = [false, false];

export const checkOriginal = (copy: 0 | 1) => {
  if (options.lockGraph && checked.includes(true)) return;
  if (canceled[copy] || canceled[1 - copy]) return;
  checked[copy] = true;
};

export const markDuplicate = (copy: 0 | 1) => {
  if (!checked[copy]) return;
  checked[copy] = false;
  canceled[copy] = true;
};

export const noOppositeMarks = () => !(canceled[0] && canceled[1]);
