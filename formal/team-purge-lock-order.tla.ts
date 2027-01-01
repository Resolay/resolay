const mutation = {};
const options = { cascade: false, ...mutation };

type Worker = 0 | 1;
type Part = "batch" | "final";

const links = [
  { id: 0, initiative: 0, outcome: 1 },
  { id: 1, initiative: 1, outcome: 0 },
];
const memberships = [
  { id: 0, team: 0, task: 0, milestone: 1 },
  { id: 1, team: 0, task: 1, milestone: 0 },
  { id: 2, team: 1, task: 0, milestone: 1 },
  { id: 3, team: 1, task: 1, milestone: 0 },
];
const part: [Part | null, Part | null] = [null, null];
const taken: [number, number] = [0, 0];

const ordered = <Row extends { id: number }>(
  kind: string,
  rows: Row[],
  parent: (row: Row) => number,
) =>
  [...rows]
    .sort((a, b) => (options.cascade ? parent(a) - parent(b) : a.id - b.id))
    .map((row) => `${kind} ${row.id}`);

const plan = (worker: Worker) => {
  if (part[worker] === null) return [];
  if (part[worker] === "batch")
    return ordered(
      "membership",
      memberships.filter((row) => row.team === worker),
      (row) => row.task,
    );
  return [
    ...ordered("link", links, (row) =>
      worker === 0 ? row.initiative : row.outcome,
    ),
    ...ordered(
      "membership",
      memberships.filter((row) => row.team !== worker),
      (row) => row.milestone,
    ),
  ];
};
const wanted = (worker: Worker) => plan(worker)[taken[worker]];
const blocked = (worker: Worker) => {
  const other = worker === 0 ? 1 : 0;
  const row = wanted(worker);
  return row !== undefined && plan(other).slice(0, taken[other]).includes(row);
};

export const start = (worker: Worker, next: Part) => {
  if (part[worker] === null) part[worker] = next;
};
export const advance = (worker: Worker) => {
  if (part[worker] === null || blocked(worker)) return;
  if (wanted(worker) === undefined) {
    part[worker] = null;
    taken[worker] = 0;
  } else taken[worker] += 1;
};

export const purgeWorkersNeverDeadlock = () => !(blocked(0) && blocked(1));
