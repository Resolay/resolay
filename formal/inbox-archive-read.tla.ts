type Row = 0 | 1;
type Archive = Row | "read" | null;

const mutation = {};
const options = { useUpdatedRow: true, ...mutation };
const rows: Row[] = [0, 1];
const archived: Archive[] = [null, null];
let changed: Row[] | null = null;
let target: Row | null = null;
let wrongUndo = false;

export const archiveElsewhere = (row: Row) => {
  if (archived[row] === null) archived[row] = row;
};

export const archiveRead = () => {
  if (changed !== null) return;
  changed = rows.filter((row) => archived[row] === null);
  for (const row of changed) archived[row] = "read";
  target = options.useUpdatedRow ? (changed.at(-1) ?? null) : 1;
};

export const undoArchiveRead = () => {
  if (changed === null) return;
  if (target === null) {
    wrongUndo ||= changed.length > 0;
    return;
  }
  const archive = archived[target];
  const restored = rows.filter(
    (row) => archive !== null && archived[row] === archive,
  );
  for (const row of restored) archived[row] = null;
  wrongUndo ||= restored.join() !== changed.join() || changed.length === 0;
  changed = null;
};

export const undoMatchesBulkArchive = () => !wrongUndo;
