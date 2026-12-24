type Task = "alpha" | "beta";
type Tab = "priority" | "other";
type Row = { task: Task; tab: Tab; read: boolean };
type View = { tab: Tab; upTo: number; shown: Task[] };

const mutation = {};
const inboxTabsOptions = {
  boundPriority: true,
  boundOther: false,
  ...mutation,
};

const rows: Row[] = [];
let view: View | null = null;
let readOutsideTab = false;

function holdsPriority(task: Task, upTo: number): boolean {
  return rows
    .slice(0, upTo)
    .some((row) => row.task === task && row.tab === "priority");
}

export const notify = (task: Task, tab: Tab) => {
  if (rows.length < 3) rows.push({ task, tab, read: false });
};

export const openTab = (tab: Tab) => {
  const inTab = (row: Row) =>
    holdsPriority(row.task, rows.length) === (tab === "priority");
  const upTo = rows.findLastIndex(inTab) + 1;
  if (view || upTo === 0) return;
  view = { tab, upTo, shown: rows.filter(inTab).map((row) => row.task) };
};

export const markAllRead = () => {
  if (!view) return;
  const { tab, upTo, shown } = view;
  const bounded =
    tab === "priority"
      ? inboxTabsOptions.boundPriority
      : inboxTabsOptions.boundOther;
  for (const row of rows.slice(0, upTo)) {
    const priority = holdsPriority(row.task, bounded ? upTo : rows.length);
    if (row.read || priority !== (tab === "priority")) continue;
    row.read = true;
    readOutsideTab ||= !shown.includes(row.task);
  }
  view = null;
};

export const readAllStaysInShownTab = () => !readOutsideTab;
