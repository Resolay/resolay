import { eventLogCoverage } from "../event-log.tla.ts";

export * from "../event-log.tla.ts";

export const notRenewalBudgetRefusalRetriesReached = () =>
  !eventLogCoverage.renewalBudgetRefusalRetries;
