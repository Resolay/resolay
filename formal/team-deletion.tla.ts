type Writer = "move" | "edit";
type Team = 0 | 1;

const mutation = {};
const options = {
  reverseEdit: false,
  ignoreDeletion: false,
  staleRestore: false,
  ...mutation,
};
const held: [Writer | "delete" | null, Writer | "delete" | null] = [null, null];
const done = { move: false, edit: false, delete: false };
let deleted = false;
let lateWrite = false;

function next(writer: Writer): Team | null {
  const first = writer === "edit" && options.reverseEdit ? 1 : 0;
  if (held[first] !== writer) return first;
  const second = first === 0 ? 1 : 0;
  return held[second] === writer ? null : second;
}

function canRun(writer: Writer) {
  const team = next(writer);
  return !done[writer] && (team === null || held[team] === null);
}

export const write = (writer: Writer) => {
  if (!canRun(writer)) return;
  const team = next(writer);
  if (team !== null) {
    if (team !== 0 || !deleted || options.ignoreDeletion) {
      held[team] = writer;
      return;
    }
  } else if (deleted) lateWrite = true;
  done[writer] = true;
  if (held[0] === writer) held[0] = null;
  if (held[1] === writer) held[1] = null;
};

export const removeTeam = () => {
  if (done.delete) return;
  if (held[0] === null) held[0] = "delete";
  else if (held[0] === "delete") {
    deleted = true;
    done.delete = true;
    held[0] = null;
  }
};

export const noLateWrite = () => !lateWrite;

export const noDeadlock = () =>
  (done.move && done.edit && done.delete) ||
  canRun("move") ||
  canRun("edit") ||
  (!done.delete && (held[0] === null || held[0] === "delete"));

let expired = false;
let restoring = false;
let purged = false;
let restored = false;

export const requestRestore = () => {
  if (deleted && !expired) restoring = true;
};

export const reachDeadline = () => {
  if (deleted) expired = true;
};

export const purge = () => {
  if (deleted && expired && held[0] === null) purged = true;
};

export const restore = () => {
  if (restoring && held[0] === null && (options.staleRestore || !expired)) {
    deleted = false;
    restored = true;
  }
};

export const removalIsFinal = () => !(purged && restored);
