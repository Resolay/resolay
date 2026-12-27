const mutation = {};
const options = { dropFollowUp: false, ...mutation };

let known = 0;
let shown = 0;
let reading = -1;
let askedAgain = false;

export const openList = () => {
  if (reading < 0) reading = known;
};

export const learnChange = () => {
  if (known === 3) return;
  known += 1;
  if (reading < 0) reading = known;
  else askedAgain = true;
};

export const finishRead = () => {
  if (reading < 0) return;
  shown = reading;
  reading = askedAgain && !options.dropFollowUp ? known : -1;
  askedAgain = false;
};

export const knownChangeHasARead = () =>
  shown === known || reading === known || (reading >= 0 && askedAgain);
