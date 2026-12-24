import { sessionPersonCoverage } from "../session-person.tla.ts";

export * from "../session-person.tla.ts";

export const notLateRefusalReached = () => !sessionPersonCoverage.lateRefusal;
