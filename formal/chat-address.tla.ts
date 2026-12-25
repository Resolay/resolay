type Failure = { used: number; stored: number };

const mutation = {};
const chatAddressOptions = {
  compareWhenStopping: true,
  compareWhenCounting: true,
  ...mutation,
};

const maxAttempts = 4;
const replacements = 3;
let address = 0;
let sending: number | null = null;
let attempts = 0;
let counted: Failure | null = null;
let stopped: Failure | null = null;

export const replaceAddress = () => {
  if (address < replacements) address += 1;
};

export const sendMessage = () => {
  if (sending === null && stopped === null) sending = address;
};

export const recordFailure = (answer: "gone" | "failed") => {
  if (sending === null) return;
  const failure = { used: sending, stored: address };
  sending = null;
  const stops = answer === "gone" || attempts + 1 === maxAttempts;
  const compares = stops
    ? chatAddressOptions.compareWhenStopping
    : chatAddressOptions.compareWhenCounting;
  if (compares && failure.used !== failure.stored) return;
  attempts += 1;
  if (stops) stopped = failure;
  else counted = failure;
};

export const onlyStoredAddressStops = () =>
  stopped === null || stopped.used === stopped.stored;

export const onlyStoredAddressCounts = () =>
  counted === null || counted.used === counted.stored;
