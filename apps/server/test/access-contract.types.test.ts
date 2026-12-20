import { expectTypeOf, test } from "vitest";
import {
  type Access,
  accessContract,
  defineAccessContract,
} from "./access-contract.ts";

test("the table requires every operation and rejects unknown operations", () => {
  const { getLiveness, ...remaining } = accessContract;
  // @ts-expect-error The table is missing the liveness operation.
  const missing = defineAccessContract({ ...remaining });
  const extra = defineAccessContract({
    ...accessContract,
    // @ts-expect-error An unknown operation cannot claim an existing route.
    unknownOperation: getLiveness,
  });
  expectTypeOf(missing).not.toHaveProperty("getLiveness");
  expectTypeOf(extra).toHaveProperty("unknownOperation");
});

test("public access requires an expected anonymous outcome", () => {
  type MissingOutcome = Omit<typeof accessContract.getLiveness, "anonymous">;
  expectTypeOf<MissingOutcome>().not.toExtend<Access>();
});
