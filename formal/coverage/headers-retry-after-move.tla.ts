import { headersCoverage } from "../headers.tla.ts";

export * from "../headers.tla.ts";

export const notRetryAfterMoveReached = () => !headersCoverage.retryAfterMove;
