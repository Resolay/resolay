type Row = 0 | 1;
type Archive = Row | "read" | null;

const mutation = {};
const options = { useUpdatedRow: true, recheckEligibility: true, ...mutation };
const rows: Row[] = [0, 1];
const archived: Archive[] = [null, null];
const eligible = [true, true];
let candidates: Row[] | null = null;
let archivedIneligible = false;
let changed: Row[] | null = null;
let target: Row | null = null;
let wrongUndo = false;

export const archiveElsewhere = (row: Row) => {
  if (archived[row] === null) archived[row] = row;
};

export const makeIneligible = (row: Row) => {
  if (archived[row] === null) eligible[row] = false;
};

export const beginArchiveRead = () => {
  if (candidates !== null || changed !== null) return;
  candidates = rows.filter((row) => archived[row] === null && eligible[row]);
};

export const archiveRead = () => {
  if (candidates === null) return;
  changed = candidates.filter(
    (row) =>
      archived[row] === null && (!options.recheckEligibility || eligible[row]),
  );
  archivedIneligible ||= changed.some((row) => !eligible[row]);
  candidates = null;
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

export const archiveReadKeepsIneligible = () => !archivedIneligible;
