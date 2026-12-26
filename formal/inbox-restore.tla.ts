type Row = { archivedAt: number | null };

const mutation = {};
const restoreOptions = {
  matchArchiveTime: true,
  ...mutation,
};

const rows: Row[] = [];
const archives: number[][] = [];
let viewed: number | null = null;
let wrongRestore = false;

export const arrive = () => {
  if (rows.length < 3) rows.push({ archivedAt: null });
};

export const viewGroup = () => {
  const newest = rows.findLastIndex((row) => row.archivedAt === null);
  if (viewed === null && newest !== -1) viewed = newest;
};

export const archiveViewed = () => {
  if (viewed === null || archives.length === 3) return;
  const taken: number[] = [];
  for (const [index, row] of rows.entries()) {
    if (index > viewed || row.archivedAt !== null) continue;
    row.archivedAt = archives.length;
    taken.push(index);
  }
  archives.push(taken);
  viewed = null;
};

export const restore = (named: 0 | 1 | 2) => {
  const archivedAt = rows[named]?.archivedAt ?? null;
  if (archivedAt === null) return;
  const taken = archives.findLast((each) => each.includes(named)) ?? [];
  for (const [index, row] of rows.entries()) {
    if (row.archivedAt === null) continue;
    const restored = restoreOptions.matchArchiveTime
      ? row.archivedAt === archivedAt
      : index <= named;
    if (restored) row.archivedAt = null;
    wrongRestore ||= restored !== taken.includes(index);
  }
};

export const restoreMatchesArchive = () => !wrongRestore;
