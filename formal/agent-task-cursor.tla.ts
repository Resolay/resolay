const mutation = {};
const options = { liveBoundary: false, ...mutation };

let boundaryRank = 1;
let cursor: number | null = null;
let seen: number[] = [];
let finished = false;

export const firstPage = () => {
  if (cursor !== null) return;
  cursor = boundaryRank * 10;
  seen = [1, 0];
};

export const changeBoundaryStatus = () => {
  if (cursor === null || finished) return;
  boundaryRank = 0;
};

export const nextPage = () => {
  if (cursor === null || finished) return;
  const after = options.liveBoundary ? boundaryRank * 10 : cursor;
  const keys = [boundaryRank * 10, 2, 13, 24];
  seen.push(...[0, 1, 2, 3].filter((id) => (keys[id] ?? 0) > after));
  finished = true;
};

export const continuationKeepsItsBoundary = () =>
  !finished || seen.join(",") === "1,0,2,3";
