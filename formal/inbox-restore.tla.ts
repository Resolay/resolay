type Task = 0 | 1;
type Row = { task: Task; archivedAt: number | null };

const mutation = {};
const restoreOptions = {
  matchArchiveTime: true,
  ...mutation,
};

const rows: Row[] = [];
const archives: number[][] = [];
let viewed: number | null = null;
let wrongRestore = false;

export const arrive = (task: Task) => {
  if (rows.length < 3) rows.push({ task, archivedAt: null });
};

export const viewGroup = () => {
  const newest = rows.findLastIndex((row) => row.archivedAt === null);
  if (viewed === null && newest !== -1) viewed = newest;
};

export const archiveViewed = (allTasks: boolean) => {
  if (viewed === null || archives.length === 3) return;
  const task = rows[viewed]?.task;
  const taken: number[] = [];
  for (const [index, row] of rows.entries()) {
    if (
      index > viewed ||
      row.archivedAt !== null ||
      (!allTasks && row.task !== task)
    )
      continue;
    row.archivedAt = archives.length;
    taken.push(index);
  }
  archives.push(taken);
  viewed = null;
};

export const restore = (named: 0 | 1 | 2, archivedTogether: boolean) => {
  const anchor = rows[named];
  if (!anchor || anchor.archivedAt === null) return;
  const archivedAt = anchor.archivedAt;
  const batch = archives.findLastIndex((each) => each.includes(named));
  for (const [index, row] of rows.entries()) {
    if (
      row.archivedAt === null ||
      (!archivedTogether && row.task !== anchor.task)
    )
      continue;
    const restored = restoreOptions.matchArchiveTime
      ? row.archivedAt === archivedAt
      : index <= named;
    if (restored) row.archivedAt = null;
    const sameArchive =
      archives.findLastIndex((each) => each.includes(index)) === batch;
    wrongRestore ||= restored !== sameArchive;
  }
};

export const restoreMatchesArchive = () => !wrongRestore;
