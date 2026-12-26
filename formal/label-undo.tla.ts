const mutation = {};
const options = { keepLater: true, ...mutation };

const removed = 1;
const added = 2;
let labels = added;
let version = 1;
let setByOther = 0;
let latest = { labels, version };
let step: "send" | "read" | "retry" | "done" = "send";

export const addLabel = (label: 4 | 8) => {
  if (setByOther & label) return;
  labels |= label;
  setByOther |= label;
  version += 1;
};

function restore(base: number) {
  labels = options.keepLater ? (base & ~added) | removed : removed;
  version += 1;
}

export const send = () => {
  if (step !== "send") return;
  if (version === 1) {
    restore(added);
    step = "done";
  } else step = "read";
};

export const readLatest = () => {
  if (step !== "read") return;
  latest = { labels, version };
  step = "retry";
};

export const retry = () => {
  if (step !== "retry") return;
  if (latest.version === version) restore(latest.labels);
  step = "done";
};

export const laterLabelsStay = () => (labels & setByOther) === setByOther;
