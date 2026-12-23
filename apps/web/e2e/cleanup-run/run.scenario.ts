import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { serverUrl, setupToken } from "../instance.ts";
import { startInstance } from "../start-instance.ts";

const scenario = process.env.RESOLAY_CLEANUP_SCENARIO;
const startedMarker = process.env.RESOLAY_CLEANUP_STARTED_MARKER;
const longerThanTheOuterTestWaits = 600_000;

test("the run reaches its tests with the instance of the run and one of its own", async ({
  request,
}) => {
  test.setTimeout(longerThanTheOuterTestWaits);
  expect((await request.get(new URL("/readyz", serverUrl).href)).ok()).toBe(
    true,
  );
  if (startedMarker === undefined) throw new Error("no marker path");
  if (scenario === "hold") {
    await startInstance({
      port: "any",
      publicUrl: new URL("http://127.0.0.1"),
      setupToken,
    });
  }
  writeFileSync(startedMarker, "started");
  if (scenario === "fail") throw new Error("the scenario fails its test");
  if (scenario === "hold") await new Promise(() => {});
});
