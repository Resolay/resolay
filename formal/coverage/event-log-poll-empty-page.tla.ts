import { eventLogCoverage } from "../event-log.tla.ts";

export * from "../event-log.tla.ts";

export const notEmptyPollReached = () => !eventLogCoverage.emptyPoll;
