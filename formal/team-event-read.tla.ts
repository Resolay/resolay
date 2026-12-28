type Stage = "active" | "deleted" | "restored" | "removed";

const mutation = {};
const options = { repeatableRead: true, checkCutoff: true, ...mutation };
let stage: Stage = "active";
let snapshot: Stage | null = null;
let result: { stage: Stage; oldEvent: boolean; changed: boolean } | null = null;

const readsOldEvent = (state: Stage) =>
  state === "active" || state === "restored";

export const beginRead = () => {
  if (snapshot !== null) return;
  snapshot = stage;
};

export const deleteTeam = () => {
  if (stage === "active" || stage === "restored") stage = "deleted";
};

export const restoreTeam = () => {
  if (stage === "deleted") stage = "restored";
};

export const removeTeam = () => {
  if (stage === "deleted") stage = "removed";
};

export const finishRead = () => {
  if (snapshot === null) return;
  const events = options.repeatableRead ? snapshot : stage;
  result = {
    stage: snapshot,
    oldEvent: readsOldEvent(snapshot),
    changed: events === "deleted" || events === "restored",
  };
  snapshot = null;
};

export const pageUsesOneSnapshot = () =>
  result === null ||
  (result.oldEvent === readsOldEvent(result.stage) &&
    result.changed ===
      (result.stage === "deleted" || result.stage === "restored"));

let queued = false;
let startedAt: Stage | null = null;

export const queueOldEvent = () => {
  if (stage === "active") queued = true;
};

export const startSend = () => {
  if (!queued || !readsOldEvent(stage)) return;
  if (options.checkCutoff && stage === "restored") return;
  startedAt = stage;
};

export const oldSendStartedBeforeDeletion = () =>
  startedAt === null || startedAt === "active";
