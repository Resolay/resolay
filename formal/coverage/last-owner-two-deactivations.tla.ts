import { lastOwnerCoverage } from "../last-owner.tla.ts";

export * from "../last-owner.tla.ts";

export const notTwoDeactivationsReached = () =>
  !lastOwnerCoverage.twoDeactivations;
