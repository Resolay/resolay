import { linkTokenCoverage } from "../link-token.tla.ts";

export * from "../link-token.tla.ts";

export const notSecondUseRefusedReached = () =>
  !linkTokenCoverage.secondUseRefused;
