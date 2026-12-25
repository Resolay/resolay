type Person = "first" | "second";
type SignIn = { holdsWorkspace: boolean; pending: boolean; done: boolean };

const mutation = {};
const passwordSwitchOptions = { deleteBeforeLock: false, ...mutation };

let passwordSignIn = true;
let holdsWorkspace = false;
let turningOff: { deleted: boolean } | null = null;
let turnedOff = 0;
const signIns: Record<Person, SignIn> = {
  first: { holdsWorkspace: false, pending: false, done: false },
  second: { holdsWorkspace: false, pending: false, done: false },
};
const sessions: Person[] = [];

export const holdWorkspace = (person: Person) => {
  const signIn = signIns[person];
  if (signIn.done || signIn.holdsWorkspace || holdsWorkspace) return;
  signIns[person] = passwordSignIn
    ? { ...signIn, holdsWorkspace: true }
    : { ...signIn, done: true };
};

export const startSession = (person: Person) => {
  const signIn = signIns[person];
  if (!signIn.holdsWorkspace || signIn.pending) return;
  signIns[person] = { ...signIn, pending: true };
};

export const commitSignIn = (person: Person) => {
  const signIn = signIns[person];
  if (!signIn.pending) return;
  sessions.push(person);
  signIns[person] = { holdsWorkspace: false, pending: false, done: true };
};

export const beginTurnOff = () => {
  if (turningOff || turnedOff === 2) return;
  turningOff = { deleted: false };
};

export const lockWorkspace = () => {
  const held = Object.values(signIns).some((signIn) => signIn.holdsWorkspace);
  if (!turningOff || holdsWorkspace || held) return;
  holdsWorkspace = true;
};

export const deleteSessions = () => {
  if (!turningOff || turningOff.deleted) return;
  if (!holdsWorkspace && !passwordSwitchOptions.deleteBeforeLock) return;
  sessions.length = 0;
  turningOff = { deleted: true };
};

export const commitTurnOff = () => {
  if (!turningOff?.deleted || !holdsWorkspace) return;
  passwordSignIn = false;
  holdsWorkspace = false;
  turningOff = null;
  turnedOff += 1;
};

export const turnOn = () => {
  if (passwordSignIn || turningOff) return;
  passwordSignIn = true;
  for (const person of ["first", "second"] as const) {
    signIns[person] = { holdsWorkspace: false, pending: false, done: false };
  }
};

export const noPasswordSessionWhileOff = () =>
  passwordSignIn || sessions.length === 0;
