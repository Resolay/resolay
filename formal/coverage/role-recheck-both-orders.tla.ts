import { roleRecheckCoverage } from "../role-recheck.tla.ts";

export * from "../role-recheck.tla.ts";

export const notBothOrdersReached = () => !roleRecheckCoverage.bothOrders;
