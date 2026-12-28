const mutation = {};
const options = { trustPreview: false, ...mutation };

let occupied = false;
let previewed = false;
let deleted = false;
let refused = false;

export const preview = () => {
  if (!occupied && !deleted) previewed = true;
};

export const addRecord = () => {
  if (!deleted) occupied = true;
};

export const confirm = () => {
  if (!previewed || deleted || refused) return;
  if (occupied && !options.trustPreview) refused = true;
  else deleted = true;
};

export const deletedTeamWasEmpty = () => !deleted || !occupied;
