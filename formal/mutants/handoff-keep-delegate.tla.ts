import { handoffOptions } from "../handoff.tla.ts";

handoffOptions.keepReassignedDelegate = true;

export {
  assignmentEventsMatchChanges,
  beginDeparture,
  commitDeparture,
  commitPatch,
  delegateDiffersFromAssignee,
  departedDelegateCleared,
  handoffNoteRequiresChange,
  holderMatchesAssignment,
  lockPatchMembers,
  lockTaskForPatch,
  patchResultMatchesRequest,
  requestPatch,
} from "../handoff.tla.ts";
