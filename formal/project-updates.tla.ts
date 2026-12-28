const mutation = {};
const options = { trustEarlierAccess: false, ...mutation };

let writable = true;
let phase = "idle";
let postedAfterLoss = false;

export const beginPost = () => {
  if (phase !== "idle" || !writable) return;
  phase = "waiting";
};

export const loseAccessOrArchive = () => {
  if (phase === "locked") return;
  writable = false;
};

export const lockProject = () => {
  if (phase !== "waiting") return;
  phase = writable || options.trustEarlierAccess ? "locked" : "refused";
};

export const commitPost = () => {
  if (phase !== "locked") return;
  postedAfterLoss = !writable;
  phase = "done";
};

export const projectWritableAtPost = () => !postedAfterLoss;
