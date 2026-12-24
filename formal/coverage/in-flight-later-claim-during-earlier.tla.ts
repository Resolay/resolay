import { inFlightCoverage } from "../in-flight.tla.ts";

export * from "../in-flight.tla.ts";

export const notLaterClaimDuringEarlierReached = () =>
  !inFlightCoverage.laterClaimDuringEarlier;
