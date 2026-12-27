const mutation = {};
const options = {
  readUnderLock: true,
  holdAccess: true,
  ...mutation,
};

let resolvedBy: 0 | 1 | null = null;
let deleted = false;
let member0 = true;
let phase0: "idle" | "held" | "locked" = "idle";
let phase1: "idle" | "held" | "locked" = "idle";
let seen0: "open" | "resolved" | "deleted" = "open";
let seen1: "open" | "resolved" | "deleted" = "open";
let deleting = false;
let started = 0;
let events = 0;
let badTransition = false;
let unauthorizedWrite = false;

const current = (): "open" | "resolved" | "deleted" =>
  deleted ? "deleted" : resolvedBy === null ? "open" : "resolved";

export const beginResolve = (actor: 0 | 1) => {
  if (started === 2) return;
  if (actor === 0 && (phase0 !== "idle" || !member0)) return;
  if (actor === 1 && phase1 !== "idle") return;
  started += 1;
  if (actor === 0) {
    phase0 = "held";
    seen0 = current();
  } else {
    phase1 = "held";
    seen1 = current();
  }
};

export const removeMember = () => {
  if (!member0) return;
  if (options.holdAccess && phase0 !== "idle") return;
  member0 = false;
};

export const lockComment = (actor: 0 | 1) => {
  if (deleting || phase0 === "locked" || phase1 === "locked") return;
  if (actor === 0 && phase0 === "held") {
    phase0 = "locked";
    if (options.readUnderLock) seen0 = current();
  } else if (actor === 1 && phase1 === "held") {
    phase1 = "locked";
    if (options.readUnderLock) seen1 = current();
  }
};

export const commitResolve = () => {
  const actor = phase0 === "locked" ? 0 : phase1 === "locked" ? 1 : null;
  if (actor === null) return;
  const seen = actor === 0 ? seen0 : seen1;
  if (seen === "open") {
    badTransition ||= deleted || resolvedBy !== null;
    unauthorizedWrite ||= actor === 0 && !member0;
    resolvedBy = actor;
    events += 1;
  }
  if (actor === 0) phase0 = "idle";
  else phase1 = "idle";
};

export const lockForDelete = () => {
  if (deleted || deleting || phase0 === "locked" || phase1 === "locked") return;
  deleting = true;
};

export const commitDelete = () => {
  if (!deleting) return;
  deleted = true;
  resolvedBy = null;
  deleting = false;
};

export const resolutionChangesOnceOnLiveThread = () =>
  !badTransition && events <= 1 && (!deleted || resolvedBy === null);

export const removedCallerCannotResolve = () => !unauthorizedWrite;
