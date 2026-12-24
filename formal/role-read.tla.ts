type Role = "admin" | "member";
type Read = {
  acceptedAsAdmin: boolean;
  roleAtStatement: Role | null;
  reachesEveryTeam: boolean;
};

const mutation = {};
const roleReadOptions = {
  readRoleInStatement: true,
  requireStartingRole: true,
  ...mutation,
};

let role: Role = "admin";
const reads: Read[] = [];

export const acceptRequest = () => {
  if (reads.length === 2) return;
  reads.push({
    acceptedAsAdmin: role === "admin",
    roleAtStatement: null,
    reachesEveryTeam: false,
  });
};

export const runStatement = (slot: 0 | 1) => {
  const read = reads[slot];
  if (!read || read.roleAtStatement) return;
  const accepted = read.acceptedAsAdmin || !roleReadOptions.requireStartingRole;
  const holdsRole = role === "admin" || !roleReadOptions.readRoleInStatement;
  reads[slot] = {
    ...read,
    roleAtStatement: role,
    reachesEveryTeam: accepted && holdsRole,
  };
};

export const changeRole = (to: Role) => {
  role = to;
};

export const formerAdminReadsAsMember = () =>
  reads.every(
    (read) => !read.reachesEveryTeam || read.roleAtStatement === "admin",
  );

export const newAdminKeepsStartingRights = () =>
  reads.every((read) => !read.reachesEveryTeam || read.acceptedAsAdmin);

export const roleReadCoverage = {
  get adminThroughout() {
    return reads.some((read) => read.reachesEveryTeam);
  },
};
