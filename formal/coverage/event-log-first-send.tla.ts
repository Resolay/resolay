import { eventLogCoverage } from "../event-log.tla.ts";

export * from "../event-log.tla.ts";

export const notFirstSendReached = () => !eventLogCoverage.firstSend;
