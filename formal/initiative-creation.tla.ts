type Request = { tag: number; waiting: boolean };

const mutation = {};
const options = { compareUnderLock: true, ...mutation };

const requests: [Request | null, Request | null] = [null, null];
const created: number[] = [];

export const send = (slot: 0 | 1) => {
  requests[slot] ??= { tag: created.length, waiting: false };
};

export const arrive = (slot: 0 | 1) => {
  const request = requests[slot];
  if (!request || request.waiting) return;
  if (!options.compareUnderLock && request.tag !== created.length) return;
  requests[slot] = { ...request, waiting: true };
};

export const create = (slot: 0 | 1) => {
  const request = requests[slot];
  if (!request?.waiting) return;
  requests[slot] = { ...request, waiting: false };
  if (options.compareUnderLock && request.tag !== created.length) return;
  created.push(request.tag);
};

export const oneCreationPerTag = () => new Set(created).size === created.length;
