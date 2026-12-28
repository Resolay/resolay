const mutation = {};
const options = { trustPreview: false, countOnly: false, ...mutation };

let crossingLink = false;
let ledProject = 0;
let otherParticipant = false;
const blocked = () => crossingLink || (ledProject !== 0 && otherParticipant);
let previewed: number | null = null;
let deleted = false;
let refused = false;

export const preview = () => {
  if (!blocked() && !deleted) previewed = ledProject;
};

export const linkTasks = () => {
  if (!deleted) crossingLink = true;
};

export const assignLead = () => {
  if (deleted) return;
  ledProject = 1;
  otherParticipant = true;
};

export const addTeam = () => {
  if (!deleted) otherParticipant = true;
};

export const removeTeam = () => {
  if (!deleted) otherParticipant = false;
};

export const replaceProject = () => {
  if (!deleted && ledProject !== 0) ledProject = 2;
};

export const confirm = () => {
  if (previewed === null || deleted || refused) return;
  if (blocked() && !options.trustPreview) refused = true;
  else if (
    ledProject !== previewed &&
    (!options.countOnly || !ledProject || !previewed)
  )
    refused = true;
  else deleted = true;
};

export const deletedTeamHasNoBlockers = () => !deleted || !blocked();
export const deletedProjectMatchesPreview = () =>
  !deleted || ledProject === previewed;
