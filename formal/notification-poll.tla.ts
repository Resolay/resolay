const mutation = {};
const options = { capCursor: true, ...mutation };
let head = 0;
let fanout = 0;
let cursor = 0;
let seen = 0;
let owesRead = false;

export const publish = () => {
  if (head < 2) head += 1;
};

export const fanOut = () => {
  if (fanout < head) fanout += 1;
};

export const look = () => {
  if (cursor === head) return;
  owesRead = true;
  cursor = options.capCursor ? fanout : head;
};

export const read = () => {
  if (!owesRead) return;
  seen = fanout;
  owesRead = false;
};

export const settledPageHasNotifications = () =>
  fanout < head || cursor < head || owesRead || seen === head;
