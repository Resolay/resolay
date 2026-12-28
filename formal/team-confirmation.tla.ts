const mutation = {};
const options = { trustPreview: false, ...mutation };

let crossingLink = false;
let ledProject = false;
const blocked = () => crossingLink || ledProject;
let previewed = false;
let deleted = false;
let refused = false;

export const preview = () => {
  if (!blocked() && !deleted) previewed = true;
};

export const linkTasks = () => {
  if (!deleted) crossingLink = true;
};

export const assignLead = () => {
  if (!deleted) ledProject = true;
};

export const confirm = () => {
  if (!previewed || deleted || refused) return;
  if (blocked() && !options.trustPreview) refused = true;
  else deleted = true;
};

export const deletedTeamHasNoBlockers = () => !deleted || !blocked();
