type Team = "a" | "b";
type Visibility = "private" | "public";
type Phase = "idle" | "checked" | "done";

const mutation = {};
const readOptions = {
  skipReaderCheckOnContent: false,
  ...mutation,
};

let team: Team = "a";
let member = true;
let visibility: Visibility = "public";
let phase: Phase = "idle";
let delivered = false;
let deliveredWithAccess = true;

const canRead = () => team === "a" && (member || visibility === "public");

export const checkAccess = () => {
  if (phase !== "idle") return;
  phase = canRead() ? "checked" : "done";
};

export const readContent = () => {
  if (phase !== "checked") return;
  const readable = canRead();
  if (readable || readOptions.skipReaderCheckOnContent) {
    delivered = true;
    deliveredWithAccess = readable;
  }
  phase = "done";
};

export const moveTask = () => {
  if (team === "a") team = "b";
};

export const removeMember = () => {
  if (member) member = false;
};

export const makePrivate = () => {
  if (visibility === "public") visibility = "private";
};

export const contentOnlyReadWithAccess = () =>
  !delivered || deliveredWithAccess;
