type Person = "ada" | "noa";
type Client = "first" | "second";
type Change = {
  kind: "demotion" | "deactivation";
  by: Person | null;
  target: Person;
  rows: Person[];
  seen: Person[];
  phase: "locking" | "locked" | "decided" | "done";
  allowed: boolean;
};

const mutation = {};
const lastOwnerOptions = {
  lockCaller: true,
  readCallerAgain: true,
  readOwnersAgain: true,
  witnessIsLocked: true,
  ...mutation,
};

const people: Person[] = ["ada", "noa"];
const owner: Record<Person, boolean> = { ada: true, noa: false };
const active: Record<Person, boolean> = { ada: true, noa: true };
const lockedBy: Record<Person, Client | null> = { ada: null, noa: null };
const changes: Record<Client, Change | null> = { first: null, second: null };
let roleChanges = 0;

function activeOwners(): Person[] {
  return people.filter((person) => owner[person] && active[person]);
}

function other(person: Person): Person {
  return person === "ada" ? "noa" : "ada";
}

export const changeRole = (by: Person, makeOwner: boolean) => {
  const target = other(by);
  if (roleChanges === 3 || owner[target] === makeOwner) return;
  if (!activeOwners().includes(by)) return;
  if (people.some((person) => lockedBy[person])) return;
  owner[target] = makeOwner;
  roleChanges += 1;
};

export const acceptDemotion = (client: Client, by: Person) => {
  if (changes[client] || !activeOwners().includes(by)) return;
  const target = other(by);
  changes[client] = {
    kind: "demotion",
    by,
    target,
    rows: lastOwnerOptions.lockCaller ? people : [target],
    seen: [],
    phase: "locking",
    allowed: true,
  };
};

export const startDeactivation = (client: Client, target: Person) => {
  if (changes[client]) return;
  const seen = activeOwners();
  changes[client] = {
    kind: "deactivation",
    by: null,
    target,
    rows: people.filter((person) => person === target || seen.includes(person)),
    seen,
    phase: "locking",
    allowed: true,
  };
};

export const lockRow = (client: Client) => {
  const change = changes[client];
  if (change?.phase !== "locking") return;
  const next = change.rows.find((person) => lockedBy[person] !== client);
  if (!next || lockedBy[next]) return;
  lockedBy[next] = client;
  if (change.rows.every((person) => lockedBy[person] === client)) {
    changes[client] = { ...change, phase: "locked" };
  }
};

export const readAgain = (client: Client) => {
  const change = changes[client];
  if (change?.phase !== "locked") return;
  let allowed = true;
  if (change.by) {
    allowed =
      !lastOwnerOptions.readCallerAgain || activeOwners().includes(change.by);
  } else {
    const owners = lastOwnerOptions.readOwnersAgain
      ? activeOwners()
      : change.seen;
    allowed =
      !owners.includes(change.target) ||
      owners.some(
        (person) =>
          person !== change.target &&
          (!lastOwnerOptions.witnessIsLocked || change.rows.includes(person)),
      );
  }
  changes[client] = { ...change, phase: "decided", allowed };
};

export const commitChange = (client: Client) => {
  const change = changes[client];
  if (change?.phase !== "decided") return;
  if (change.allowed) {
    if (change.kind === "demotion") owner[change.target] = false;
    else active[change.target] = false;
  }
  for (const person of people) {
    if (lockedBy[person] === client) lockedBy[person] = null;
  }
  changes[client] = { ...change, phase: "done" };
};

export const activeOwnerRemains = () => activeOwners().length > 0;

export const lastOwnerCoverage = {
  get twoDeactivations() {
    const done = Object.values(changes).filter(
      (change) => change?.kind === "deactivation" && change.phase === "done",
    );
    return (
      done.length === 2 &&
      done.filter((change) => change?.allowed).length === 1 &&
      done.every((change) => change?.seen.length === 2)
    );
  },
};
