type Team = "A" | "B";
type Project = "P" | "Q";
type Pair = { team: Team; project: Project };
type Snapshot = { team: Team; project: Project | null; linkedQ: boolean };
type Placements = { hiddenInitiative: Pair; excludedMilestone: Pair };

const mutation = {};
const options = { eager: false, ...mutation };

const selected: Pair = { team: "A", project: "P" };
let task: Snapshot = { ...selected, linkedQ: true };
let saved: Placements = {
  hiddenInitiative: selected,
  excludedMilestone: selected,
};
const commits: Snapshot[] = [task];
let draft: Snapshot | null = null;
let staged: Placements | null = null;
let writes = 0;

function capture(previous: Placements, { team, project, linkedQ }: Snapshot) {
  if (!project) return previous;
  const pair = { team, project };
  return {
    hiddenInitiative:
      project === "P" || linkedQ ? pair : previous.hiddenInitiative,
    excludedMilestone: project === "P" ? pair : previous.excludedMilestone,
  };
}

function write(next: Snapshot) {
  if (writes === 2 || commits.length === 4) return;
  writes += 1;
  draft = next;
  if (options.eager) staged = capture(staged ?? saved, next);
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
  task = draft;
  saved = staged ?? capture(saved, task);
  commits.push(task);
  finish();
};

function matches(pair: Pair, expected: Snapshot | undefined) {
  return pair.team === expected?.team && pair.project === expected.project;
}

export const lastCommittedPlacement = () => {
  const initiative = commits.findLast(
    (row) => row.project === "P" || (row.project === "Q" && row.linkedQ),
  );
  const milestone = commits.findLast((row) => row.project === "P");
  return (
    matches(saved.hiddenInitiative, initiative) &&
    matches(saved.excludedMilestone, milestone)
  );
};
