type Team = "beta" | "gamma";
type Page = "first" | "second";
type Teams = Record<Team, boolean>;
type Edit = {
  version: number;
  seen: Teams;
  requested: Teams | null;
  original: Teams | null;
  answer: "saved" | "conflict" | null;
};

const mutation = {};
const projectTeamsOptions = {
  advanceVersion: true,
  ...mutation,
};

const names: Team[] = ["beta", "gamma"];
let teams: Teams = { beta: false, gamma: false };
let version = 1;
const edits: Record<Page, Edit | null> = { first: null, second: null };
let lostUnseenTeam = false;

export const openProject = (page: Page) => {
  if (edits[page]) return;
  edits[page] = {
    version,
    seen: { ...teams },
    requested: null,
    original: null,
    answer: null,
  };
};

export const requestTeams = (page: Page, beta: boolean, gamma: boolean) => {
  const edit = edits[page];
  if (!edit || edit.requested) return;
  edits[page] = { ...edit, requested: { beta, gamma } };
};

export const readTeams = (page: Page) => {
  const edit = edits[page];
  if (!edit?.requested || edit.original) return;
  edits[page] = { ...edit, original: { ...teams } };
};

export const commitTeams = (page: Page) => {
  const edit = edits[page];
  if (!edit?.requested || !edit.original || edit.answer) return;
  const { requested, original, seen } = edit;
  if (edit.version !== version) {
    edits[page] = { ...edit, answer: "conflict" };
    return;
  }
  const before = teams;
  const nextOf = (team: Team) =>
    requested[team] === original[team] ? before[team] : requested[team];
  const after = { beta: nextOf("beta"), gamma: nextOf("gamma") };
  const changed = names.some((team) => after[team] !== before[team]);
  if (projectTeamsOptions.advanceVersion && changed) version += 1;
  lostUnseenTeam = names.some(
    (team) => before[team] && !seen[team] && !after[team],
  );
  teams = after;
  edits[page] = { ...edit, answer: "saved" };
};

export const savedEditsKeepUnseenTeams = () => !lostUnseenTeam;
