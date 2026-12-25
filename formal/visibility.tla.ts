type Writer = "first" | "second";
type Visibility = "private" | "public";
type Write = { holdsHead: boolean; teamPublic: boolean | null; done: boolean };
type Entry =
  | { by: Writer; teamPublic: boolean }
  | { by: "change"; to: Visibility; teamPublic: boolean };

const mutation = {};
const visibilityOptions = {
  readBeforeHeadLock: false,
  matchCurrentVisibility: false,
  storeNewVisibilityOnChange: false,
  ...mutation,
};

let visibility: Visibility = "private";
let headHolder: Writer | "change" | null = null;
const writes: Record<Writer, Write> = {
  first: { holdsHead: false, teamPublic: null, done: false },
  second: { holdsHead: false, teamPublic: null, done: false },
};
let change: { to: Visibility; holdsHead: boolean } | null = null;
const log: Entry[] = [];
let webhook = { paused: false, fanoutThrough: 0 };
const queued: number[] = [];

export const lockHead = (writer: Writer) => {
  const write = writes[writer];
  if (write.done || write.holdsHead || headHolder) return;
  headHolder = writer;
  writes[writer] = { ...write, holdsHead: true };
};

export const readVisibility = (writer: Writer) => {
  const write = writes[writer];
  if (write.done || write.teamPublic !== null) return;
  if (!write.holdsHead && !visibilityOptions.readBeforeHeadLock) return;
  writes[writer] = { ...write, teamPublic: visibility === "public" };
};

export const commitWrite = (writer: Writer) => {
  const write = writes[writer];
  if (!write.holdsHead || write.teamPublic === null) return;
  log.push({ by: writer, teamPublic: write.teamPublic });
  headHolder = null;
  writes[writer] = { ...write, holdsHead: false, done: true };
};

export const beginChange = () => {
  if (change || log.filter(({ by }) => by === "change").length === 2) return;
  change = {
    to: visibility === "private" ? "public" : "private",
    holdsHead: false,
  };
};

export const lockHeadForChange = () => {
  if (!change || change.holdsHead || headHolder) return;
  headHolder = "change";
  change = { ...change, holdsHead: true };
};

export const commitChange = () => {
  if (!change?.holdsHead) return;
  visibility = change.to;
  log.push({
    by: "change",
    to: change.to,
    teamPublic:
      !visibilityOptions.storeNewVisibilityOnChange || change.to === "public",
  });
  headHolder = null;
  change = null;
};

const selects = (entry: Entry) =>
  entry.by !== "change" && visibilityOptions.matchCurrentVisibility
    ? visibility === "public"
    : entry.teamPublic;

const queue = (position: number) => {
  if (!queued.includes(position)) queued.push(position);
};

export const fanOut = () => {
  const entry = log[webhook.fanoutThrough];
  if (webhook.paused || !entry) return;
  if (selects(entry)) queue(webhook.fanoutThrough);
  webhook = { ...webhook, fanoutThrough: webhook.fanoutThrough + 1 };
};

export const pauseWebhook = () => {
  if (!webhook.paused) webhook = { ...webhook, paused: true };
};

export const resumeWebhook = () => {
  if (webhook.paused) webhook = { ...webhook, paused: false };
};

export const replay = () => {
  log.forEach((entry, position) => {
    if (selects(entry)) queue(position);
  });
};

export const teamPublicMatchesLogOrder = () => {
  let current: Visibility = "private";
  return log.every((entry) => {
    if (entry.by === "change") {
      current = entry.to;
      return true;
    }
    return entry.teamPublic === (current === "public");
  });
};

export const webhookQueuesPublicTimeAndChanges = () => {
  let current: Visibility = "private";
  return log.every((entry, position) => {
    if (entry.by === "change") current = entry.to;
    const isQueued = queued.includes(position);
    return entry.by === "change" || current === "public"
      ? isQueued || position >= webhook.fanoutThrough
      : !isQueued;
  });
};
