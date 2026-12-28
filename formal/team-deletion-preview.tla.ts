const mutation = {};
const options = { readCommitted: false, ...mutation };

let committed = 0;
let snapshot: number | null = null;
let count: number | null = null;
let links: number | null = null;

export const beginPreview = () => {
  if (snapshot === null) snapshot = committed;
};

export const readCounts = () => {
  if (snapshot !== null && count === null) count = snapshot;
};

export const changeTeam = () => {
  committed = 1;
};

export const readLinks = () => {
  if (count !== null && links === null)
    links = options.readCommitted ? committed : snapshot;
};

export const previewMatchesSnapshot = () =>
  links === null || (links === snapshot && count === snapshot);
