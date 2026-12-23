import { writeFileSync } from "node:fs";
import { expect, inject, test } from "vitest";

const scenario = process.env.RESOLAY_CLEANUP_SCENARIO;
const startedMarker = process.env.RESOLAY_CLEANUP_STARTED_MARKER;

test("the run reaches its tests with a cluster", async () => {
  expect(inject("postgresAdminUrl")).toMatch(/^postgres:/);
  if (scenario === "fail") throw new Error("the scenario fails its test");
  if (scenario === "hold") {
    if (startedMarker === undefined) throw new Error("no marker path");
    writeFileSync(startedMarker, "started");
    await new Promise(() => {});
  }
});
