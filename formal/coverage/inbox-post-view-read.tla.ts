import { inboxCoverage } from "../inbox.tla.ts";

export * from "../inbox.tla.ts";

export const notPostViewReadReached = () => !inboxCoverage.postViewRead;
