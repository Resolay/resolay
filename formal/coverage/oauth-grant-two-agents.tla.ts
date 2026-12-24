import { oauthGrantCoverage } from "../oauth-grant.tla.ts";

export * from "../oauth-grant.tla.ts";

export const notTwoAgentsReached = () => !oauthGrantCoverage.twoAgents;
