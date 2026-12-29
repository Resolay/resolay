const mutation = {};
const options = { usePublishedVersion: true, ...mutation };
let version = 1;
let shown = 1;
let published = 0;
let received = false;
let externalEdit = false;
let filterBase = 0;
let result = "pending";

export const publishDisplay = () => {
  if (published || externalEdit) return;
  published = ++version;
};

export const changeViewElsewhere = () => {
  if (externalEdit || result !== "pending") return;
  externalEdit = true;
  version++;
};

export const saveFilter = () => {
  if (!published || filterBase) return;
  filterBase = shown;
};

export const receiveDisplay = () => {
  if (!published || received) return;
  received = true;
  shown = published;
};

export const writeFilter = () => {
  if (!received || !filterBase || result !== "pending") return;
  const base = options.usePublishedVersion ? published : filterBase;
  result = base === version ? "saved" : "conflict";
};

export const filterSaveAccountsForOwnPublish = () =>
  result === "pending" || result === (externalEdit ? "conflict" : "saved");
