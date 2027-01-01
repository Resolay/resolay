type Team = "A" | "B";
type Project = "P" | "Q";
type Pair = { team: Team; project: Project };
type Snapshot = { team: Team; project: Project | null; linkedQ: boolean };
type Placements = {
  hiddenInitiative: Pair | null;
  excludedMilestone: Pair | null;
  selected: Pair | null;
};

const mutation = {};
const options = {
  eager: false,
  original: true,
  initial: true,
  follow: true,
  ...mutation,
};

let task: Snapshot = { team: "A", project: "P", linkedQ: true };
let saved: Placements = {
  hiddenInitiative: null,
  excludedMilestone: null,
  selected: null,
};
const commits: Snapshot[] = [task];
let draft: Snapshot | null = null;
let staged: Placements | null = null;
let writes = 0;
let choosing = false;
let chosen: number | null = null;

function pick(seen: Snapshot[], initiative: boolean, prior: Pair | null) {
  const row = seen.find(
    ({ project, linkedQ }) =>
      project === "P" || (initiative && project === "Q" && linkedQ),
  );
  return row?.project ? { team: row.team, project: row.project } : prior;
}

function capture(previous: Placements, from: Snapshot, to: Snapshot) {
  const seen = options.original ? [to, from] : [to];
  return {
    hiddenInitiative: pick(seen, true, previous.hiddenInitiative),
    excludedMilestone: pick(seen, false, previous.excludedMilestone),
    selected:
      chosen !== null && options.follow
        ? pick(seen, true, previous.selected)
        : previous.selected,
  };
}

function linked({ project, linkedQ }: Snapshot) {
  return project === "P" || (project === "Q" && linkedQ);
}

function write(next: Snapshot) {
  if (choosing || writes === 2 || commits.length === 4) return;
  const current = draft ?? task;
  writes += 1;
  draft = next;
  if (options.eager) staged = capture(staged ?? saved, current, next);
}

export const moveTeam = () => {
  const current = draft ?? task;
  write({ ...current, team: current.team === "A" ? "B" : "A" });
};

export const leaveProject = () => {
  const current = draft ?? task;
  if (current.project) write({ ...current, project: null });
};

export const returnToProject = (project: Project) => {
  const current = draft ?? task;
  if (!current.project) write({ ...current, project });
};

export const changeLink = () => {
  const current = draft ?? task;
  if (current.project === "Q") write({ ...current, linkedQ: !current.linkedQ });
};

export const select = () => {
  if (!draft && !choosing && chosen === null && linked(task)) choosing = true;
};

function finish() {
  draft = null;
  staged = null;
  writes = 0;
  choosing = false;
}

export const rollback = () => {
  finish();
};

export const commit = () => {
  if (choosing) {
    chosen = commits.length - 1;
    if (options.initial)
      saved = { ...saved, selected: pick([task], true, null) };
    finish();
  }
  if (!draft) return;
  saved = staged ?? capture(saved, task, draft);
  task = draft;
  commits.push(task);
  finish();
};

function matches(pair: Pair | null, expected: Snapshot | undefined) {
  return pair?.team === expected?.team && pair?.project === expected?.project;
}

export const lastCommittedPlacement = () => {
  if (commits.length === 1)
    return !saved.hiddenInitiative && !saved.excludedMilestone;
  const initiative = commits.findLast(
    (row) => row.project === "P" || (row.project === "Q" && row.linkedQ),
  );
  const milestone = commits.findLast((row) => row.project === "P");
  return (
    matches(saved.hiddenInitiative, initiative) &&
    matches(saved.excludedMilestone, milestone)
  );
};

export const lastSelectedPlacement = () =>
  chosen === null
    ? !saved.selected
    : matches(saved.selected, commits.slice(chosen).findLast(linked));
