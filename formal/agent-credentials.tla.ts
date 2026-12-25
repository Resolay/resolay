const mutation = {};
const credentialOptions = { lockTeams: true, ...mutation };

let visibility: "public" | "private" = "public";
let changing = false;
let write = { holdsTeams: false, open: null as boolean | null, done: false };
let changedWhilePrivate = false;

export const lockTeams = () => {
  if (write.done || write.holdsTeams || changing) return;
  write = { ...write, holdsTeams: true };
};

export const readVisibility = () => {
  if (write.done || write.open !== null) return;
  if (credentialOptions.lockTeams && !write.holdsTeams) return;
  write = { ...write, open: visibility === "public" };
};

export const commitWrite = () => {
  if (write.done || write.open === null) return;
  changedWhilePrivate ||= write.open && visibility === "private";
  write = { ...write, holdsTeams: false, done: true };
};

export const beginChange = () => {
  if (visibility === "private" || changing || write.holdsTeams) return;
  changing = true;
};

export const commitChange = () => {
  if (!changing) return;
  visibility = "private";
  changing = false;
};

export const credentialsChangeOnlyWhilePublic = () => !changedWhilePrivate;
