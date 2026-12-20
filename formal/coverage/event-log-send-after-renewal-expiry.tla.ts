import { eventLogCoverage } from "../event-log.tla.ts";

export * from "../event-log.tla.ts";

export const notSendAfterRenewalExpiryReached = () =>
  !eventLogCoverage.sendAfterRenewalExpiry;
