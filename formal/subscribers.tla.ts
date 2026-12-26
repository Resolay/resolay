type Subscribe = {
  sawOwner: boolean;
  owner: boolean | null;
  member: boolean | null;
  admitted: boolean | null;
};

const mutation = {};
const subscribeOptions = {
  trustRoleBeforeWait: false,
  decideByFreeRead: false,
  ...mutation,
};

let owner = true;
let joined = false;
let subscribe: Subscribe | null = null;
let demoting = false;
let removing = false;
let admittedReader: boolean | null = null;

export const beginSubscribe = () => {
  if (subscribe) return;
  admittedReader = null;
  subscribe = { sawOwner: owner, owner: null, member: null, admitted: null };
};

export const lockRole = () => {
  if (!subscribe || subscribe.owner !== null || demoting) return;
  subscribe = {
    ...subscribe,
    owner: subscribeOptions.trustRoleBeforeWait ? subscribe.sawOwner : owner,
  };
};

export const lockMembership = () => {
  if (!subscribe || subscribe.owner === null || subscribe.member !== null) {
    return;
  }
  if (removing) return;
  subscribe = { ...subscribe, member: joined };
};

export const decide = () => {
  if (!subscribe || subscribe.member === null || subscribe.admitted !== null) {
    return;
  }
  const member = subscribeOptions.decideByFreeRead ? joined : subscribe.member;
  subscribe = { ...subscribe, admitted: subscribe.owner || member };
};

export const commitSubscribe = () => {
  if (!subscribe || subscribe.admitted === null) return;
  if (subscribe.admitted) admittedReader = owner || joined;
  subscribe = null;
};

export const lockRoleForChange = () => {
  if (demoting || (subscribe && subscribe.owner !== null)) return;
  demoting = true;
};

export const commitRoleChange = () => {
  if (!demoting) return;
  owner = !owner;
  demoting = false;
};

export const join = () => {
  if (!joined) joined = true;
};

export const lockMembershipForRemoval = () => {
  if (!joined || removing || subscribe?.member) return;
  removing = true;
};

export const commitRemoval = () => {
  if (!removing) return;
  joined = false;
  removing = false;
};

export const subscribedPersonCouldRead = () => admittedReader !== false;
