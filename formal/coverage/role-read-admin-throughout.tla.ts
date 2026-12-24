import { roleReadCoverage } from "../role-read.tla.ts";

export * from "../role-read.tla.ts";

export const notAdminThroughoutReached = () =>
  !roleReadCoverage.adminThroughout;
