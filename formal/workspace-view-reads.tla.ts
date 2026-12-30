const mutation = {};
export const options = {
  checkAccess: true,
  checkConditions: true,
  ...mutation,
};

let readable = true;
let conditions = 0;
let pending: number | null = null;
let shown = false;
let shownFor = 0;

export const startPage = () => {
  if (readable && pending === null) pending = conditions;
};

export const loseTeam = () => {
  if (!readable) return;
  readable = false;
  shown = false;
};

export const changeConditions = () => {
  if (conditions > 0) return;
  conditions += 1;
  shown = false;
};

export const finishPage = () => {
  if (pending === null) return;
  if (
    (!options.checkAccess || readable) &&
    (!options.checkConditions || pending === conditions)
  ) {
    shown = true;
    shownFor = pending;
  }
  pending = null;
};

export const onlyReadableTasksAppear = () => readable || !shown;
export const onlyMatchingTasksAppear = () => !shown || shownFor === conditions;
