type Subscribe = { sawOwner: boolean; owner: boolean | null };

const mutation = {};
const subscribeOptions = {
  trustRoleBeforeWait: false,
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
  subscribe = { sawOwner: owner, owner: null };
};

export const lockRole = () => {
  if (!subscribe || subscribe.owner !== null || demoting) return;
  const { sawOwner } = subscribe;
  subscribe = {
    sawOwner,
    owner: subscribeOptions.trustRoleBeforeWait ? sawOwner : owner,
  };
};

export const commitSubscribe = () => {
  if (!subscribe || subscribe.owner === null || removing) return;
  if (subscribe.owner || joined) admittedReader = owner || joined;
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
  if (joined && !removing) removing = true;
};

export const commitRemoval = () => {
  if (!removing) return;
  joined = false;
  removing = false;
};

export const subscribedPersonCouldRead = () => admittedReader !== false;
