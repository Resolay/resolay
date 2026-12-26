type Thread = "venue" | "date";
type Entry =
  | { kind: "mention"; thread: Thread }
  | { kind: "answer"; thread: Thread | null };
type Row = { seq: number; thread: Thread; read: boolean };

const mutation = {};
const answerOptions = {
  readAtFanOut: true,
  boundByOrder: true,
  ...mutation,
};

const log: Entry[] = [];
const rows: Row[] = [];
let fanoutSeq = 0;
let fanoutThrough = 0;
let answering: { thread: Thread | null; found: number[] } | null = null;

export const mention = (thread: Thread) => {
  if (log.length < 3) log.push({ kind: "mention", thread });
};

export const beginAnswer = (thread: Thread | null) => {
  if (answering !== null || log.length === 3) return;
  answering = { thread, found: answered(thread, Infinity) };
};

export const commitAnswer = () => {
  if (answering === null || log.length === 3) return;
  markRead(answering.found);
  log.push({ kind: "answer", thread: answering.thread });
  answering = null;
};

export const beginFanOut = () => {
  if (fanoutThrough === 0 && log.length > fanoutSeq) fanoutThrough = log.length;
};

export const commitFanOut = () => {
  if (fanoutThrough === 0) return;
  for (const [index, entry] of log.slice(0, fanoutThrough).entries()) {
    if (index >= fanoutSeq && entry.kind === "mention")
      rows.push({ seq: index, thread: entry.thread, read: false });
  }
  for (const [index, entry] of log.slice(0, fanoutThrough).entries()) {
    if (index < fanoutSeq || entry.kind !== "answer") continue;
    if (answerOptions.readAtFanOut)
      markRead(
        answered(entry.thread, answerOptions.boundByOrder ? index : Infinity),
      );
  }
  fanoutSeq = fanoutThrough;
  fanoutThrough = 0;
};

function answered(thread: Thread | null, before: number): number[] {
  return rows
    .filter(
      (row) => row.seq < before && (thread === null || row.thread === thread),
    )
    .map((row) => row.seq);
}

function markRead(seqs: readonly number[]) {
  for (const row of rows) if (seqs.includes(row.seq)) row.read = true;
}

function hasAnswer(row: Row, through: number): boolean {
  return log.some(
    (entry, index) =>
      entry.kind === "answer" &&
      index > row.seq &&
      index < through &&
      (entry.thread === null || entry.thread === row.thread),
  );
}

export const answeredMentionsAreRead = () =>
  rows.every((row) => row.read || !hasAnswer(row, fanoutSeq));

export const openMentionsStayUnread = () =>
  rows.every((row) => !row.read || hasAnswer(row, log.length));
