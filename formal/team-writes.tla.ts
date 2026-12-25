type Visibility = "private" | "public";
type Write = {
  foundPublic: boolean;
  holdsTeam: boolean | null;
  holdsMembership: boolean | null;
};

const mutation = {};
const writeOptions = {
  trustVisibilityBeforeWait: false,
  ...mutation,
};

let visibility: Visibility = "public";
let joined = false;
let delegated = false;
let write: Write | null = null;
let change: Visibility | null = null;
let removing = false;

export const beginWrite = () => {
  if (write) return;
  write = {
    foundPublic: visibility === "public",
    holdsTeam: null,
    holdsMembership: null,
  };
};

export const lockTeam = () => {
  if (!write || write.holdsTeam !== null) return;
  if (write.foundPublic && change) return;
  const stillPublic =
    visibility === "public" || writeOptions.trustVisibilityBeforeWait;
  write = { ...write, holdsTeam: write.foundPublic && stillPublic };
};

export const lockMembership = () => {
  if (!write || write.holdsTeam === null || write.holdsMembership !== null) {
    return;
  }
  if (removing) return;
  write = { ...write, holdsMembership: joined };
};

export const commitDelegation = () => {
  if (!write || write.holdsMembership === null) return;
  if (write.holdsTeam || write.holdsMembership) delegated = true;
  write = null;
};

export const lockTeamForChange = () => {
  if (change || write?.holdsTeam) return;
  change = visibility === "public" ? "private" : "public";
};

export const commitChange = () => {
  if (!change) return;
  if (change === "private" && !joined) delegated = false;
  visibility = change;
  change = null;
};

export const join = () => {
  if (!joined) joined = true;
};

export const lockMembershipForRemoval = () => {
  if (!joined || removing || write?.holdsMembership) return;
  removing = true;
};

export const commitRemoval = () => {
  if (!removing) return;
  joined = false;
  delegated = false;
  removing = false;
};

export const delegateCanReadTeam = () =>
  !delegated || joined || visibility === "public";
