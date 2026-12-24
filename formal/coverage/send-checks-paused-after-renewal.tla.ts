import { sendChecksCoverage } from "../send-checks.tla.ts";

export * from "../send-checks.tla.ts";

export const notPausedAfterRenewalStillSentReached = () =>
  !sendChecksCoverage.pausedAfterRenewalStillSent;
