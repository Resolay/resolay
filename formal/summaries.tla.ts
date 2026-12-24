type Team = "joined" | "other";
type Surface = "graph" | "inbox";
type Answer = { names: Team | null; readable: boolean };

const mutation = {};
const summariesOptions = { trustEarlierCheck: false, ...mutation };

let team: Team = "joined";
let moves = 0;
const found: Record<Surface, boolean | null> = { graph: null, inbox: null };
const answers: Record<Surface, Answer | null> = { graph: null, inbox: null };

export const moveTask = (to: Team) => {
  if (moves === 2 || to === team) return;
  team = to;
  moves += 1;
};

export const findReadable = (surface: Surface) => {
  if (found[surface] === null) found[surface] = team === "joined";
};

export const readSummaries = (surface: Surface) => {
  const earlier = found[surface];
  if (earlier === null || answers[surface]) return;
  const readable = team === "joined";
  const listed = surface === "graph" || earlier;
  const shown = summariesOptions.trustEarlierCheck
    ? earlier
    : listed && readable;
  answers[surface] = { names: shown ? team : null, readable };
};

export const answerNamesOnlyReadableTeam = () =>
  Object.values(answers).every(
    (answer) => answer === null || answer.names === null || answer.readable,
  );
