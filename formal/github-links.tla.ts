type Writer = "first" | "second";
type Edit = "link" | "unlink";
type Write = {
  edit: Edit;
  phase: "requested" | "locked";
  sawLive: boolean | null;
};

const mutation = {};
const githubLinksOptions = {
  readBeforeTaskLock: false,
  countUnchangedWrites: false,
  ...mutation,
};

let live = false;
let version = 1;
let events = 0;
const history: Edit[] = [];
let taskLock: Writer | null = null;
const writes: Record<Writer, Write | null> = { first: null, second: null };
const finished: Record<Writer, number> = { first: 0, second: 0 };

export const requestWrite = (writer: Writer, edit: Edit) => {
  if (writes[writer] || finished[writer] === 2) return;
  writes[writer] = {
    edit,
    phase: "requested",
    sawLive: githubLinksOptions.readBeforeTaskLock ? live : null,
  };
};

export const lockTask = (writer: Writer) => {
  const write = writes[writer];
  if (write?.phase !== "requested" || taskLock !== null) return;
  taskLock = writer;
  writes[writer] = {
    ...write,
    phase: "locked",
    sawLive: write.sawLive ?? live,
  };
};

export const commitWrite = (writer: Writer) => {
  const write = writes[writer];
  if (write?.phase !== "locked") return;
  const changes = write.sawLive !== (write.edit === "link");
  if (changes) {
    live = write.edit === "link";
    history.push(write.edit);
  }
  if (changes || githubLinksOptions.countUnchangedWrites) {
    version += 1;
    events += 1;
  }
  taskLock = null;
  writes[writer] = null;
  finished[writer] += 1;
};

export const linkChangesAlternate = () =>
  history.every(
    (edit, index) => edit === (index % 2 === 0 ? "link" : "unlink"),
  ) && live === (history.at(-1) === "link");

export const versionAndEventsCountChanges = () =>
  version === 1 + history.length && events === history.length;
