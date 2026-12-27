const mutation = {};
const options = { lockView: true, ...mutation };
const read: [number, number] = [-1, -1];
let fields = 0;
let committed = 0;

export const readDisplay = (tab: 0 | 1) => {
  if (read[tab] !== -1 || (options.lockView && read.includes(fields))) return;
  read[tab] = fields;
};

export const changeField = (tab: 0 | 1) => {
  const before = read[tab];
  if (before < 0) return;
  fields = before + tab + 1;
  read[tab] = -2;
  committed += 1;
};

export const bothChoicesStay = () => committed < 2 || fields === 3;
