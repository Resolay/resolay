import { repeatedWritesCoverage } from "../repeated-writes.tla.ts";

export * from "../repeated-writes.tla.ts";

export const notRepeatSavedReached = () => !repeatedWritesCoverage.repeatSaved;
