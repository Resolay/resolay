type Saved = { initiatives: number; keys: number[] };
type Request = {
  key: number;
  tag: { generation: number; initiatives: number };
  step: "sent" | "waiting";
};

const mutation = {};
const options = {
  compareUnderLock: true,
  checkGeneration: true,
  ...mutation,
};

let database: Saved = { initiatives: 0, keys: [] };
let backup: Saved | null = null;
let generation = 0;
let request0: Request | null = null;
let request1: Request | null = null;
let sent = 0;
const created: { generation: number; initiatives: number }[] = [];
let oldReplay = false;

const requestOf = (slot: 0 | 1) => (slot === 0 ? request0 : request1);
function setRequest(slot: 0 | 1, next: Request | null) {
  if (slot === 0) request0 = next;
  else request1 = next;
}

export const send = (slot: 0 | 1, key: 0 | 1) => {
  if (requestOf(slot) || sent === 3) return;
  sent += 1;
  const tag = { generation, initiatives: database.initiatives };
  setRequest(slot, { key, tag, step: "sent" });
};

const stale = ({ tag }: Request) =>
  tag.generation !== generation || tag.initiatives !== database.initiatives;

export const resend = (slot: 0 | 1, key: 0 | 1) => {
  const first = requestOf(slot === 0 ? 1 : 0);
  if (requestOf(slot) || !first || sent === 3) return;
  sent += 1;
  setRequest(slot, { ...first, key, step: "sent" });
};

export const arrive = (slot: 0 | 1) => {
  const request = requestOf(slot);
  if (request?.step !== "sent") return;
  const old = request.tag.generation !== generation;
  if (options.checkGeneration && old) return;
  if (database.keys.includes(request.key)) {
    oldReplay ||= old;
    return;
  }
  if (!options.compareUnderLock && stale(request)) return;
  setRequest(slot, { ...request, step: "waiting" });
};

export const create = (slot: 0 | 1) => {
  const request = requestOf(slot);
  if (request?.step !== "waiting") return;
  setRequest(slot, { ...request, step: "sent" });
  if (database.keys.includes(request.key)) return;
  if (options.compareUnderLock && stale(request)) return;
  created.push({ ...request.tag });
  database = {
    initiatives: database.initiatives + 1,
    keys: [...database.keys, request.key],
  };
};

export const backUp = () => {
  backup ??= database;
};

export const restore = () => {
  if (!backup || generation === 1) return;
  database = backup;
  generation = 1;
};

export const oneCreationPerTag = () =>
  created.every(
    (one, index) =>
      !created.some(
        (other, later) =>
          later > index &&
          other.generation === one.generation &&
          other.initiatives === one.initiatives,
      ),
  );

export const nothingFromBeforeARestoreIsAnswered = () => !oldReplay;
