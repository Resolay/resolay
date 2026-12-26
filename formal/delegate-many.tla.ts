type Holder = "me" | "agent" | "other";

const mutation = {};
const options = {
  reuseKey: true,
  matchVersion: true,
  ...mutation,
};

const shown = 1;
let version = shown;
let holder: Holder = "me";
let delegations = 0;
let others = 0;
let changedSince = false;
let storedKey = 0;
let storedVersion = 0;
let nextKey = 1;
let sentKey = 0;
let receipt = 0;
let step: "send" | "retry" | "done" = "send";
let changeLost = false;

export const changeByOther = (
  kind: "handBack" | "redelegate" | "reassign" | "edit",
) => {
  if (others === 2) return;
  if (kind === "handBack" && holder !== "agent") return;
  if (kind === "redelegate" && holder === "agent") return;
  if (kind === "reassign" && holder === "other") return;
  others += 1;
  version += 1;
  if (kind === "handBack") {
    holder = "me";
    changedSince = true;
  } else if (kind === "redelegate") {
    holder = "agent";
    changedSince = true;
  } else if (kind === "reassign") {
    holder = "other";
    changedSince = true;
  }
};

function delegate(key: number, expected: number): number {
  if (storedKey === key) return storedVersion;
  if (version !== expected && holder !== "me") return 0;
  holder = "agent";
  version += 1;
  delegations += 1;
  changedSince = false;
  storedKey = key;
  storedVersion = version;
  return version;
}

export const send = (answerLost: boolean) => {
  if (step !== "send") return;
  sentKey = nextKey;
  nextKey += 1;
  const saved = delegate(sentKey, shown);
  if (!answerLost) receipt = saved;
  step = answerLost ? "retry" : "done";
};

export const retry = () => {
  if (step !== "retry") return;
  const key = options.reuseKey ? sentKey : nextKey;
  if (!options.reuseKey) nextKey += 1;
  receipt = delegate(key, shown);
  step = "done";
};

export const undo = () => {
  if (!receipt) return;
  const expected = receipt;
  receipt = 0;
  const same =
    version === expected || (!options.matchVersion && holder === "agent");
  if (!same) return;
  changeLost ||= changedSince;
  holder = "me";
  version += 1;
};

export const atMostOneDelegation = () => delegations <= 1;

export const concurrentHandoffsStay = () => !changeLost;
