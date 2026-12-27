type Pull = "first" | "second";
type Hosted = "open" | "merged" | "closed" | "mergedLongAgo";
type Stored = { first: Hosted | "unread"; second: Hosted | "unread" };
type Stage = "opened" | "merged" | null;
type Status = "todo" | "started" | "done";

type Read = { value: Hosted; seen: Stored; defaultOnly: boolean };

const mutation = {};
const githubStatusOptions = {
  readRuleAtStore: true,
  readOthersUnderLock: true,
  lookAtOthers: true,
  moveOnlyOnNewStage: true,
  ...mutation,
};

let hosted: { first: Hosted; second: Hosted } = {
  first: "open",
  second: "open",
};
let stored: Stored = { first: "unread", second: "unread" };
let due = { first: true, second: true };
let reading: {
  first: Read | null;
  second: Read | null;
} = { first: null, second: null };
let secondIs: "linked" | "unlinked" | "unlisted" = "linked";
let stage: Stage = null;
let status: Status = "todo";
let setByHand = false;
let handStatusUndone = false;
let defaultOnly = false;
let movedAgainstRule = false;

function stageOf(seen: Stored): Stage | "waits" {
  const values =
    secondIs === "linked" ? [seen.first, seen.second] : [seen.first];
  if (values.includes("unread")) return "waits";
  if (values.includes("open")) return "opened";
  return values.includes("merged") ? "merged" : null;
}

function follow(next: Stage | "waits", only = defaultOnly) {
  if (next === "waits") return;
  const same = next === stage;
  stage = next;
  if (same && githubStatusOptions.moveOnlyOnNewStage) return;
  if (next === null || status === "done") return;
  const mergedElsewhere = stored.first === "merged";
  if (next === "merged" && mergedElsewhere) {
    if (only) return;
    if (defaultOnly) movedAgainstRule = true;
  }
  if (next === "opened" && status === "started") return;
  if (same && setByHand) handStatusUndone = true;
  status = next === "merged" ? "done" : "started";
  setByHand = false;
}

export const changeOnGitHub = (pull: Pull, to: Hosted) => {
  if (hosted[pull] !== "open" || to === "open") return;
  if (to === "mergedLongAgo" && stored[pull] !== "unread") return;
  hosted = { ...hosted, [pull]: to };
  due = { ...due, [pull]: true };
};

export const enableDefaultOnly = () => {
  if (hosted.first === "merged" && stored.first !== "merged")
    defaultOnly = true;
};

export const beginRead = (pull: Pull) => {
  if (reading[pull] || !due[pull]) return;
  if (pull === "second" && secondIs !== "linked") return;
  due = { ...due, [pull]: false };
  reading = {
    ...reading,
    [pull]: { value: hosted[pull], seen: stored, defaultOnly },
  };
};

export const storeRead = (pull: Pull) => {
  const read = reading[pull];
  if (!read) return;
  reading = { ...reading, [pull]: null };
  if (pull === "second" && secondIs !== "linked") return;
  const before = githubStatusOptions.readOthersUnderLock ? stored : read.seen;
  const seen = { ...before, [pull]: read.value };
  stored = { ...stored, [pull]: read.value };
  const only = githubStatusOptions.readRuleAtStore
    ? defaultOnly
    : read.defaultOnly;
  if (githubStatusOptions.lookAtOthers) follow(stageOf(seen), only);
  else follow(stageOf({ first: read.value, second: read.value }));
};

export const removeSecondLink = () => {
  if (secondIs !== "linked") return;
  secondIs = "unlinked";
  due = { ...due, first: true };
};

export const loseSecondRepository = () => {
  if (secondIs !== "linked") return;
  secondIs = "unlisted";
  follow(stageOf(stored));
};

export const setStatusByHand = () => {
  if (setByHand || status !== "started") return;
  status = "todo";
  setByHand = true;
};

const settled = () =>
  !due.first &&
  !reading.first &&
  (secondIs !== "linked" || (!due.second && !reading.second));

export const stageFollowsEveryLink = () =>
  !settled() || stage === stageOf(stored);

export const taskWaitsForEveryMerge = () => {
  const open = hosted.first === "open" || hosted.second === "open";
  return !(status === "done" && open && secondIs === "linked");
};

export const handStatusStays = () => !handStatusUndone;

export const currentRuleApplies = () => !movedAgainstRule;
