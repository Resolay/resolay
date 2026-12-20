import { graphCoverage } from "../graph.tla.ts";

export * from "../graph.tla.ts";

export const notParentUnchangedReached = () => !graphCoverage.parentUnchanged;
