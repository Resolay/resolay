type Role = "admin" | "member" | "none";
type Change = { foundRole: Role; decidedAs: Role | null };

const mutation = {};
const changeOptions = {
  trustRoleBeforeWait: false,
  ...mutation,
};

let role: Role = "admin";
let nextRole: Role | null = null;
let change: Change | null = null;
let writtenAs: Role | null = null;

const changeHoldsMembership = () =>
  change !== null && change.decidedAs !== null && role !== "none";

export const beginChange = () => {
  if (change) return;
  change = { foundRole: role, decidedAs: null };
};

export const holdMembership = () => {
  if (!change || change.decidedAs !== null || nextRole !== null) return;
  const decidedAs = changeOptions.trustRoleBeforeWait ? change.foundRole : role;
  change = { ...change, decidedAs };
};

export const commitChange = () => {
  if (!change || change.decidedAs === null) return;
  if (change.decidedAs === "admin") writtenAs = role;
  change = null;
};

export const lockMembershipForRemoval = () => {
  if (role === "none" || nextRole !== null || changeHoldsMembership()) return;
  nextRole = "none";
};

export const lockMembershipForDemotion = () => {
  if (role !== "admin" || nextRole !== null || changeHoldsMembership()) return;
  nextRole = "member";
};

export const commitMembership = () => {
  if (nextRole === null) return;
  role = nextRole;
  nextRole = null;
};

export const joinAsAdmin = () => {
  if (role === "none") role = "admin";
};

export const changeWrittenByTeamAdmin = () =>
  writtenAs === null || writtenAs === "admin";
