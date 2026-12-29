const mutation = {};
export const options = {
  checkAccount: true,
  checkCurrentList: true,
  ...mutation,
};

let account = 0;
let current = 0;
let pending: { account: number; current: number } | null = null;
let showedAnotherAccount = false;
let replacedCurrent = false;

export const selectSavedList = () => {
  if (pending === null) pending = { account, current };
};

export const receiveCurrentList = () => {
  current = 1;
};

export const switchAccount = () => {
  if (account !== 0) return;
  account = 1;
  current = 0;
};

export const finishSavedList = () => {
  if (pending === null) return;
  const answer = pending;
  pending = null;
  const anotherAccount = answer.account !== account;
  const olderList = !anotherAccount && answer.current !== current;
  if (options.checkAccount && anotherAccount) return;
  if (options.checkCurrentList && olderList) return;
  if (anotherAccount) showedAnotherAccount = true;
  if (olderList) replacedCurrent = true;
};

export const savedListBelongsToCurrentAccount = () => !showedAnotherAccount;
export const savedListDoesNotReplaceCurrent = () => !replacedCurrent;
