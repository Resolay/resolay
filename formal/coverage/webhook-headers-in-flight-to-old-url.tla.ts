import { webhookHeadersCoverage } from "../webhook-headers.tla.ts";

export * from "../webhook-headers.tla.ts";

export const notInFlightToOldUrlReached = () =>
  !webhookHeadersCoverage.inFlightToOldUrl;
