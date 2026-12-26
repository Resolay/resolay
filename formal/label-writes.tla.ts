const mutation = {};
const options = { readWhenSent: true, ...mutation };

let version = 0;
let labels = 0;
let expected = 0;
const pending: { label: number; seen: number }[] = [];

export const chooseLabel = (label: 1 | 2) => {
  if (version + pending.length === 2) return;
  pending.push({ label, seen: version });
};

export const saveLabel = () => {
  const choice = pending.shift();
  if (!choice) return;
  expected ^= choice.label;
  const seen = options.readWhenSent ? version : choice.seen;
  if (seen !== version) return;
  labels ^= choice.label;
  version += 1;
};

export const savedLabelsFollowChoices = () => labels === expected;
