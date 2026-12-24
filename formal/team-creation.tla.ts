type Creator = "first" | "second";
type Setting = "everyone" | "admins";
type Create = { read: Setting | null; done: boolean };
type Entry = Setting | "created";

const mutation = {};
const teamCreationOptions = { holdSetting: true, ...mutation };

let setting: Setting = "everyone";
let changeTo: Setting | null = null;
const creates: Record<Creator, Create> = {
  first: { read: null, done: false },
  second: { read: null, done: false },
};
const log: Entry[] = [];

export const readSetting = (creator: Creator) => {
  if (creates[creator].read !== null) return;
  if (changeTo && teamCreationOptions.holdSetting) return;
  creates[creator] = { read: setting, done: false };
};

export const finishCreate = (creator: Creator) => {
  const { read, done } = creates[creator];
  if (read === null || done) return;
  if (read === "everyone") log.push("created");
  creates[creator] = { read, done: true };
};

export const lockForChange = () => {
  if (changeTo || log.filter((entry) => entry !== "created").length === 2)
    return;
  const held = Object.values(creates).some(
    ({ read, done }) => read !== null && !done,
  );
  if (held && teamCreationOptions.holdSetting) return;
  changeTo = setting === "everyone" ? "admins" : "everyone";
};

export const commitChange = () => {
  if (!changeTo) return;
  setting = changeTo;
  log.push(changeTo);
  changeTo = null;
};

export const teamsFollowCommittedSetting = () => {
  let current: Setting = "everyone";
  return log.every((entry) => {
    if (entry === "created") return current === "everyone";
    current = entry;
    return true;
  });
};
