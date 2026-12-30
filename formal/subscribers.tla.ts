type Subscribe = {
  sawActive: boolean;
  active: boolean | null;
  member: boolean | null;
  admitted: boolean | null;
};

const mutation = {};
const subscribeOptions = {
  trustAccountBeforeWait: false,
  decideByFreeRead: false,
  ...mutation,
};

let active = true;
let joined = false;
let subscribe: Subscribe | null = null;
let changing = false;
let removing = false;
let admittedReader: boolean | null = null;

export const beginSubscribe = () => {
  if (subscribe) return;
  admittedReader = null;
  subscribe = { sawActive: active, active: null, member: null, admitted: null };
};

export const lockAccount = () => {
  if (!subscribe || subscribe.active !== null || changing) return;
  subscribe = {
    ...subscribe,
    active: subscribeOptions.trustAccountBeforeWait
      ? subscribe.sawActive
      : active,
  };
};

export const lockMembership = () => {
  if (!subscribe || subscribe.active === null || subscribe.member !== null) {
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
  subscribe = { ...subscribe, admitted: subscribe.active && member };
};

export const commitSubscribe = () => {
  if (!subscribe || subscribe.admitted === null) return;
  if (subscribe.admitted) admittedReader = active && joined;
  subscribe = null;
};

export const lockAccountForChange = () => {
  if (changing || (subscribe && subscribe.active !== null)) return;
  changing = true;
};

export const commitAccountChange = () => {
  if (!changing) return;
  active = !active;
  changing = false;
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
