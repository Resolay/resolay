type Field = "status" | "priority";
type Task = { version: number; status: number; priority: number };
type Change = { field: Field; saw: number };
type Write = Change & { seen: Task; step: "send" | "read" | "repeat" };

const mutation = {};
const repeatOptions = {
  compareValue: true,
  sendVersion: true,
  keepPageAfterRepeat: true,
  ...mutation,
};

const mine = -1;
let task: Task = { version: 0, status: 0, priority: 0 };
let page: Task = { version: 0, status: 0, priority: 0 };
let latest: Task | null = null;
const waiting: Change[] = [];
let write: Write | null = null;
let chosen = 0;
let others = 0;
let unseenChangeLost = false;
let savedByRepeat = false;

export const changeByOther = (field: Field) => {
  if (others === 2) return;
  others += 1;
  task = { ...task, version: task.version + 1, [field]: others };
};

export const choose = (field: Field) => {
  if (chosen === 2) return;
  chosen += 1;
  waiting.push({ field, saw: page[field] });
};

export const readPage = () => {
  if (waiting.length === 0) page = { ...task };
};

export const beginWrite = () => {
  if (write) return;
  const next = waiting.shift();
  if (next) write = { ...next, seen: { ...page }, step: "send" };
};

function save({ field, saw }: Change) {
  const replaced = task[field];
  unseenChangeLost ||= replaced !== mine && replaced !== saw;
  task = { ...task, version: task.version + 1, [field]: mine };
}

export const send = () => {
  if (write?.step !== "send") return;
  if (task.version !== write.seen.version) {
    write = { ...write, step: "read" };
    return;
  }
  save(write);
  page = { ...task };
  write = null;
};

export const readLatest = () => {
  if (write?.step !== "read") return;
  latest = { ...task };
  write = { ...write, step: "repeat" };
};

export const repeat = () => {
  if (write?.step !== "repeat" || !latest) return;
  const { field, seen } = write;
  const sameValue = latest[field] === seen[field];
  const sameVersion = latest.version === task.version;
  if (
    (sameValue || !repeatOptions.compareValue) &&
    (sameVersion || !repeatOptions.sendVersion)
  ) {
    save(write);
    savedByRepeat = true;
    if (!repeatOptions.keepPageAfterRepeat) page = { ...task };
  }
  write = null;
  latest = null;
};

export const unseenChangeStays = () => !unseenChangeLost;

export const repeatedWritesCoverage = {
  get repeatSaved() {
    return savedByRepeat;
  },
};
