import { eventLogOptions } from "../event-log.tla.ts";

eventLogOptions.lockHead = false;

export {
  allocateSeq,
  beginFanOut,
  beginWrite,
  claimDelivery,
  commitFanOut,
  commitWrite,
  deliveredOnlyWithRetry,
  finishDelivery,
  gaplessCommitOrder,
  insertEvents,
  noCommittedEventLost,
  rollbackFanOut,
  rollbackWrite,
} from "../event-log.tla.ts";
