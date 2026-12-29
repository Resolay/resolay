const mutation = {};
const options = { checkVisit: true, ...mutation };

let visit = 0;
let firstAnswered = false;
let secondAnswered = false;
let focused = false;

export const chooseResult = () => {
  if (visit === 2) return;
  visit++;
  focused = false;
};

export const receiveLiveComment = () => {
  if (visit === 0 || firstAnswered) return;
  firstAnswered = true;
  if (!options.checkVisit || visit === 1) focused = true;
};

export const receiveDeletion = () => {
  if (visit === 2) secondAnswered = true;
};

export const onlyCurrentVisitFocuses = () =>
  focused === (visit === 1 && firstAnswered && !secondAnswered);
