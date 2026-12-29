const mutation = {};
export const options = { checkAccess: true, ...mutation };

let readable = true;
let generation = 0;
let pending: number | null = null;
let shown = false;

export const startPage = () => {
  if (readable && pending === null) pending = generation;
};

export const loseTeam = () => {
  if (!readable || generation > 0) return;
  readable = false;
  generation += 1;
  shown = false;
};

export const finishPage = () => {
  if (pending === null) return;
  shown = !options.checkAccess || pending === generation;
  pending = null;
};

export const onlyReadableTasksAppear = () => readable || !shown;
