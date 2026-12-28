const mutation = {};
const options = { keepChoice: true, ...mutation };
let checked = false;
let eligible = false;
let chosen = "";
let shown = "unassigned";
let queued = false;
let written = "";

const create = () => {
  if (queued && (checked || chosen !== "")) {
    written = shown;
    queued = false;
  }
};

const choose = (value: string) => {
  if (written !== "") return;
  chosen = value;
  shown = value;
  queued = false;
};

const finishRead = (member: boolean) => {
  if (checked) return;
  checked = true;
  eligible = member;
  if (chosen === "" || (eligible && !options.keepChoice)) {
    shown = eligible ? "holder" : "unassigned";
  }
  if (!eligible && chosen === "") queued = false;
  create();
};

export const chooseAssignee = () => choose("manual");
export const clearAssignee = () => choose("unassigned");
export const findHolder = () => finishRead(true);
export const excludeHolder = () => finishRead(false);
export const requestCreate = () => {
  if (written !== "") return;
  queued = true;
  create();
};

export const holderFollowsChoiceAndEligibility = () => {
  const expected = chosen || (eligible ? "holder" : "unassigned");
  return (
    shown === expected &&
    (written === "" || ((chosen !== "" || checked) && written === expected))
  );
};
