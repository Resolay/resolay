import type { TaskRefusal } from "../apps/server/src/domain/tasks.ts";
import {
  type Actor,
  type Assignment,
  actorIds,
  desiredNote,
  expectedAssignment,
  type Operation,
  type PatchName,
  targets,
} from "./handoff-payload.ts";

type Connection = "first" | "second";

export type PatchCase =
  | TaskRefusal
  | {
      assignment: Assignment;
      hasNote: boolean;
      actualPayload: number;
      expectedPayload: number;
      withoutEmbedded: number;
      withLeaveMessage: number;
    };

const taskWrites: Record<string, PatchCase> = {};
const mutation = {};
const handoffOptions = {
  keepReassignedDelegate: false,
  wrongHolder: false,
  skipDeparture: false,
  dropStoredNote: false,
  wrongAssignment: false,
  dropEmbeddedNote: false,
  useLeaveMessage: false,
  closeWithoutTeamLock: false,
  ...mutation,
};

let assignee: Actor = 0;
let delegate: Actor = 0;
let holder: Actor = 0;
let firstPatch: PatchName | null = null;
let secondPatch: PatchName | null = null;
let firstMembers = -1;
let secondMembers = -1;
let taskLock: Connection | null = null;
let membership:
  | "active"
  | "leaving"
  | "deactivating"
  | "closing"
  | "left"
  | "deactivated"
  | "closed" = "active";
let actualPayloadId = -1;
let expectedPayloadId = -1;
let noteMismatch = false;
let patchMismatch = false;

export const requestPatch = (connection: Connection, name: PatchName) => {
  if (connection === "first" && firstPatch === null) firstPatch = name;
  if (connection === "second" && secondPatch === null) secondPatch = name;
};

export const lockPatchMembers = (connection: Connection) => {
  const name = connection === "first" ? firstPatch : secondPatch;
  const members = connection === "first" ? firstMembers : secondMembers;
  if (name === null || members >= 0 || membership === "closing") return;
  const target = targets[name];
  if (
    target >= 2 &&
    (membership === "leaving" || membership === "deactivating")
  )
    return;
  const active = target >= 2 && membership !== "active" ? target - 2 : target;
  if (connection === "first") firstMembers = active;
  else secondMembers = active;
};

export const lockTaskForPatch = (connection: Connection) => {
  const members = connection === "first" ? firstMembers : secondMembers;
  if (taskLock === null && members >= 0) taskLock = connection;
};

function member(id: Actor, members: number): boolean {
  return id === 0 || (id === 1 ? members % 2 === 1 : members >= 2);
}

function apply(name: Operation, members: number) {
  const before = { assignee, delegate, holder };
  const outcome =
    taskWrites[`${before.assignee}/${before.delegate}/${name}/${members}`];
  if (!outcome) throw new Error("Missing task case. Run pnpm formal.");
  const desired = expectedAssignment(name, before);
  const body = desiredNote(name);
  const relay =
    desired.assignee !== before.assignee ||
    desired.delegate !== before.delegate;
  const outside = [
    ...new Set([
      ...(desired.assignee !== before.assignee &&
      !member(desired.assignee, members)
        ? [actorIds[desired.assignee]]
        : []),
      ...(desired.delegate !== before.delegate &&
      !member(desired.delegate, members)
        ? [actorIds[desired.delegate]]
        : []),
    ]),
  ];
  const expectedRefusal =
    outside.length > 0
      ? { problem: "actor-not-member", actorIds: outside }
      : body !== null && !relay
        ? {
            problem: "handoff-without-change",
            assigneeId: actorIds[before.assignee],
            delegateId: actorIds[before.delegate],
          }
        : null;
  if ("problem" in outcome) {
    patchMismatch ||=
      JSON.stringify(outcome) !== JSON.stringify(expectedRefusal);
    return;
  }

  const actual = { ...outcome.assignment };
  if (handoffOptions.wrongAssignment && name === "assign-ada") {
    actual.assignee = 0;
    actual.holder = actual.delegate;
  }
  patchMismatch ||=
    expectedRefusal !== null ||
    actual.assignee !== desired.assignee ||
    actual.delegate !== desired.delegate;
  assignee = actual.assignee;
  delegate = actual.delegate;
  holder = actual.holder;
  if (
    handoffOptions.keepReassignedDelegate &&
    before.delegate !== 0 &&
    actual.assignee === before.delegate
  ) {
    delegate = before.delegate;
  }
  if (handoffOptions.wrongHolder && delegate !== 0) holder = assignee;

  const hasNote = !handoffOptions.dropStoredNote && outcome.hasNote;
  noteMismatch ||=
    (body !== null && !relay) || hasNote !== (body !== null && relay);
  const actualPayload =
    handoffOptions.dropEmbeddedNote && name === "delegate-with-note"
      ? outcome.withoutEmbedded
      : handoffOptions.useLeaveMessage && name === "deactivated"
        ? outcome.withLeaveMessage
        : outcome.actualPayload;
  if (actualPayload !== outcome.expectedPayload) {
    actualPayloadId = actualPayload;
    expectedPayloadId = outcome.expectedPayload;
  }
}

export const commitPatch = (connection: Connection) => {
  const name = connection === "first" ? firstPatch : secondPatch;
  const members = connection === "first" ? firstMembers : secondMembers;
  if (taskLock !== connection || name === null || members < 0) return;
  apply(name, members);
  if (connection === "first") {
    firstPatch = null;
    firstMembers = -1;
  } else {
    secondPatch = null;
    secondMembers = -1;
  }
  taskLock = null;
};

export const beginDeparture = (
  departure: "left" | "deactivated" | "closed",
) => {
  if (membership !== "active") return;
  if (departure === "closed") {
    const teamHeld = firstMembers >= 0 || secondMembers >= 0;
    if (teamHeld && !handoffOptions.closeWithoutTeamLock) return;
    membership = "closing";
    return;
  }
  if (firstMembers >= 2 || secondMembers >= 2) return;
  membership = departure === "left" ? "leaving" : "deactivating";
};

export const commitDeparture = () => {
  if (
    membership !== "leaving" &&
    membership !== "deactivating" &&
    membership !== "closing"
  )
    return;
  const departure =
    membership === "deactivating"
      ? "deactivated"
      : membership === "closing"
        ? "closed"
        : "left";
  if (delegate === 2) {
    if (taskLock !== null) return;
    if (!handoffOptions.skipDeparture) apply(departure, 0);
  }
  membership = departure;
};

export const holderMatchesAssignment = () => holder === (delegate || assignee);

export const delegateDiffersFromAssignee = () =>
  delegate === 0 || delegate !== assignee;

export const departedDelegateCleared = () =>
  (membership !== "left" &&
    membership !== "deactivated" &&
    membership !== "closed") ||
  delegate !== 2;

export const assignmentEventsMatchChanges = () =>
  actualPayloadId === expectedPayloadId;

export const handoffNoteRequiresChange = () => !noteMismatch;

export const patchResultMatchesRequest = () => !patchMismatch;
