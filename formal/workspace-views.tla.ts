const mutation = {};
const options = { replaceFilter: false, ...mutation };
let visible = true;
let team = true;
let edited = false;
let opened: boolean | null = null;
let saved = false;

export const loseTeam = () => {
  visible = false;
};
export const openView = () => {
  if (opened === null) opened = visible && team;
};
export const editTeam = () => {
  edited = true;
  team = false;
};
export const saveName = () => {
  if (opened === null || saved || edited) return;
  if (options.replaceFilter) team = opened;
  saved = true;
};
export const untouchedTeamsStay = () => team === !edited;
