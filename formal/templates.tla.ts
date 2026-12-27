const mutation = {};
const options = { countUnderLock: true, ...mutation };
let count = 49;
const pending: number[] = [];

export const requestTemplate = () => {
  if (count + pending.length < 51) pending.push(count);
};

export const commitTemplate = () => {
  const seen = pending.shift();
  if (seen !== undefined && (options.countUnderLock ? count : seen) < 50)
    count++;
};

export const teamHasRoom = () => count <= 50;
