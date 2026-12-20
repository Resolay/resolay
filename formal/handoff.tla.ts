type PatchName =
  | "assign-ada"
  | "assign-bob"
  | "clear-assignee"
  | "delegate-ada"
  | "delegate-bob"
  | "clear-delegate"
  | "hand-back";
type Pending = {
  name: PatchName;
  selected: boolean;
  activeMember: Actor;
};
type Connection = "first" | "second";

export type Actor = 0 | 1 | 2;
export type Operation = PatchName | "left" | "deactivated";
type Assignment = { assignee: Actor; delegate: Actor; holder: Actor };
export type PatchCase =
  | { problem: string }
  | {
      assignment: Assignment;
      relay: boolean;
      events: string[];
      assignmentReferencesMatch: boolean;
      noteMatches: boolean;
      hasNote: boolean;
    };

export const targets: Record<PatchName, Actor> = {
  "assign-ada": 1,
  "assign-bob": 2,
  "clear-assignee": 0,
  "delegate-ada": 1,
  "delegate-bob": 2,
  "clear-delegate": 0,
  "hand-back": 0,
};

const taskWrites: Record<string, PatchCase> = {};
export const handoffOptions = { keepReassignedDelegate: false };

let assignment: Assignment = {
  assignee: 0,
  delegate: 0,
  holder: 0,
};
const pending: Record<Connection, Pending | null> = {
  first: null,
  second: null,
};
let taskLock: Connection | null = null;
let membership: "active" | "leaving" | "deactivating" | "left" | "deactivated" =
  "active";
let eventMismatch = false;
let noteMismatch = false;
let patchMismatch = false;

export const requestPatch = (connection: Connection, name: PatchName) => {
  if (pending[connection] !== null) return;
  pending[connection] = { name, selected: false, activeMember: 0 };
};

export const lockPatchMembers = (connection: Connection) => {
  const request = pending[connection];
  if (!request || request.selected) return;
  const target = targets[request.name];
  if (
    target === 2 &&
    (membership === "leaving" || membership === "deactivating")
  )
    return;
  request.selected = true;
  request.activeMember = target === 2 && membership !== "active" ? 0 : target;
};

export const lockTaskForPatch = (connection: Connection) => {
  if (taskLock === null && pending[connection]?.selected) taskLock = connection;
};

function apply(name: Operation, activeMember: Actor) {
  const before = assignment;
  const outcome =
    taskWrites[`${before.assignee}/${before.delegate}/${name}/${activeMember}`];
  if (!outcome) throw new Error("Missing task case. Run pnpm formal.");
  const requestedNote =
    name === "hand-back" || name === "left" || name === "deactivated";
  const assignee =
    name === "assign-ada" || name === "assign-bob" || name === "clear-assignee"
      ? targets[name]
      : before.assignee;
  const requestedDelegate =
    name === "delegate-ada" ||
    name === "delegate-bob" ||
    name === "clear-delegate"
      ? targets[name]
      : requestedNote
        ? 0
        : before.delegate;
  const delegate = requestedDelegate === assignee ? 0 : requestedDelegate;
  const expectedProblem =
    (assignee !== 0 &&
      assignee !== before.assignee &&
      assignee !== activeMember) ||
    (delegate !== 0 &&
      delegate !== before.delegate &&
      delegate !== activeMember)
      ? "actor-not-member"
      : requestedNote &&
          assignee === before.assignee &&
          delegate === before.delegate
        ? "handoff-without-change"
        : null;
  patchMismatch ||=
    ("problem" in outcome ? outcome.problem : null) !== expectedProblem;
  if ("problem" in outcome) {
    if (name === "hand-back" && before.delegate === 0) {
      noteMismatch ||= outcome.problem !== "handoff-without-change";
    }
    return;
  }

  const after = outcome.assignment;
  patchMismatch ||= after.assignee !== assignee || after.delegate !== delegate;
  assignment = { ...after };
  if (
    handoffOptions.keepReassignedDelegate &&
    before.delegate !== 0 &&
    after.assignee === before.delegate
  ) {
    assignment.delegate = before.delegate;
  }

  const assigned = before.assignee !== after.assignee;
  const delegated = before.delegate !== after.delegate;
  const relay = assigned || delegated;
  const expected = [
    ...(relay ? ["task.updated"] : []),
    ...(assigned ? ["task.assigned"] : []),
    ...(delegated ? ["task.delegated"] : []),
    ...(relay && requestedNote ? ["comment.created"] : []),
  ];
  eventMismatch ||=
    outcome.events.length !== expected.length ||
    outcome.events.some((event, index) => event !== expected[index]) ||
    outcome.relay !== relay ||
    !outcome.assignmentReferencesMatch;
  noteMismatch ||=
    (requestedNote && (!relay || !outcome.noteMatches)) ||
    outcome.hasNote !== (requestedNote && relay);
}

export const commitPatch = (connection: Connection) => {
  const request = pending[connection];
  if (taskLock !== connection || !request) return;
  apply(request.name, request.activeMember);
  pending[connection] = null;
  taskLock = null;
};

export const beginDeparture = (departure: "left" | "deactivated") => {
  if (
    membership !== "active" ||
    pending.first?.activeMember === 2 ||
    pending.second?.activeMember === 2
  )
    return;
  membership = departure === "left" ? "leaving" : "deactivating";
};

export const commitDeparture = () => {
  if (membership !== "leaving" && membership !== "deactivating") return;
  const departure = membership === "leaving" ? "left" : "deactivated";
  if (assignment.delegate === 2) {
    if (taskLock !== null) return;
    apply(departure, 0);
  }
  membership = departure;
};

export const holderMatchesAssignment = () =>
  assignment.holder === (assignment.delegate || assignment.assignee);

export const delegateDiffersFromAssignee = () =>
  assignment.delegate === 0 || assignment.delegate !== assignment.assignee;

export const departedDelegateCleared = () =>
  (membership !== "left" && membership !== "deactivated") ||
  assignment.delegate !== 2;

export const assignmentEventsMatchChanges = () => !eventMismatch;

export const handoffNoteRequiresChange = () => !noteMismatch;

export const patchResultMatchesRequest = () => !patchMismatch;
