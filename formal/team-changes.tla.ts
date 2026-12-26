type Role = "admin" | "member" | "none";
type Change = { holdsRow: boolean; decidedAs: Role | null };

const mutation = {};
const changeOptions = {
  decideByUnheldRow: false,
  ...mutation,
};

let role: Role = "none";
let nextRole: Role | null = null;
let change: Change | null = null;
let writtenAs: Role | null = null;

const rowIsHeld = () => change?.holdsRow === true;

export const holdMembership = () => {
  if (change || nextRole !== null) return;
  change = { holdsRow: role !== "none", decidedAs: null };
};

export const decide = () => {
  if (!change || change.decidedAs !== null) return;
  const usesRow = change.holdsRow || changeOptions.decideByUnheldRow;
  change = { ...change, decidedAs: usesRow ? role : "none" };
};

export const commitChange = () => {
  if (!change || change.decidedAs === null) return;
  if (change.decidedAs === "admin") writtenAs = role;
  change = null;
};

export const joinAsAdmin = () => {
  if (role === "none") role = "admin";
};

export const lockMembershipForRemoval = () => {
  if (role === "none" || nextRole !== null || rowIsHeld()) return;
  nextRole = "none";
};

export const lockMembershipForDemotion = () => {
  if (role !== "admin" || nextRole !== null || rowIsHeld()) return;
  nextRole = "member";
};

export const commitMembership = () => {
  if (nextRole === null) return;
  role = nextRole;
  nextRole = null;
};

export const changeWrittenByTeamAdmin = () =>
  writtenAs === null || writtenAs === "admin";
