const mutation = {};
const options = { shareViews: false, ...mutation };

type View = "active" | "all";
let current: View = "active";
let active: View | null = null;
let all: View | null = null;
let pendingActive = true;
let askedForAll = false;
let pendingAll = false;

export const switchView = () => {
  if (!askedForAll) pendingAll = true;
  askedForAll = true;
  current = current === "active" ? "all" : "active";
};

export const answerActive = () => {
  if (!pendingActive) return;
  pendingActive = false;
  active = "active";
  if (options.shareViews) all = active;
};

export const answerAll = () => {
  if (!pendingAll) return;
  pendingAll = false;
  all = "all";
  if (options.shareViews) active = all;
};

export const eachViewShowsItsOwnRows = () => {
  const shown = current === "active" ? active : all;
  return (
    shown === current ||
    (shown === null && (current === "active" ? pendingActive : pendingAll))
  );
};
