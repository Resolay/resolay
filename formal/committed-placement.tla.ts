type Team = "A" | "B";
type Project = "P" | "Q";
type Pair = { team: Team; project: Project };
type Snapshot = {
  team: Team;
  project: Project | null;
  linkedQ: boolean;
  moved: boolean;
};
type Placements = {
  hiddenInitiative: Pair | null;
  excludedMilestone: Pair | null;
};

const mutation = {};
const options = { eager: false, original: true, ...mutation };

let task: Snapshot = { team: "A", project: "P", linkedQ: true, moved: false };
let saved: Placements = { hiddenInitiative: null, excludedMilestone: null };
const commits: Snapshot[] = [];
let draft: Snapshot | null = null;
let staged: Placements | null = null;
let writes = 0;

function pick(seen: Snapshot[], initiative: boolean, prior: Pair | null) {
  const row = seen.find(
    ({ project, linkedQ }) =>
      project === "P" || (initiative && project === "Q" && linkedQ),
  );
  return row?.project ? { team: row.team, project: row.project } : prior;
}

function capture(previous: Placements, from: Snapshot, to: Snapshot) {
  const origin = { ...from, linkedQ: to.linkedQ };
  const seen = options.original ? [to, origin] : [to];
  return {
    hiddenInitiative: pick(seen, true, previous.hiddenInitiative),
    excludedMilestone: pick(seen, false, previous.excludedMilestone),
  };
}

function write(next: Snapshot) {
  if (writes === 2 || commits.length > 5) return;
  const current = draft ?? task;
  writes += 1;
  draft = next;
  if (options.eager && next.moved)
    staged = capture(staged ?? saved, current, next);
}

export const moveTeam = () => {
  const current = draft ?? task;
  const team = current.team === "A" ? "B" : "A";
  write({ ...current, team, moved: true });
};

export const leaveProject = () => {
  const current = draft ?? task;
  if (current.project) write({ ...current, project: null, moved: true });
};

export const returnToProject = (project: Project) => {
  const current = draft ?? task;
  if (!current.project) write({ ...current, project, moved: true });
};

export const changeLink = () => {
  const current = draft ?? task;
  if (current.project === "Q") write({ ...current, linkedQ: !current.linkedQ });
};

function finish() {
  draft = null;
  staged = null;
  writes = 0;
}

export const rollback = () => {
  finish();
};

export const commit = () => {
  if (!draft) return;
  if (draft.moved) {
    saved = staged ?? capture(saved, task, draft);
    commits.push({ ...task, linkedQ: draft.linkedQ, moved: true });
  }
  commits.push(draft);
  task = { ...draft, moved: false };
  finish();
};

function matches(pair: Pair | null, expected: Snapshot | undefined) {
  return pair?.team === expected?.team && pair?.project === expected?.project;
}

export const lastCommittedPlacement = () => {
  const initiative = commits.findLast(
    (row) =>
      row.moved &&
      (row.project === "P" || (row.project === "Q" && row.linkedQ)),
  );
  const milestone = commits.findLast((row) => row.moved && row.project === "P");
  return (
    matches(saved.hiddenInitiative, initiative) &&
    matches(saved.excludedMilestone, milestone)
  );
};
