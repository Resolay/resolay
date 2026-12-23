import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { serverUrl, setupToken } from "../instance.ts";
import { startInstance } from "../start-instance.ts";

const scenario = process.env.RESOLAY_CLEANUP_SCENARIO;
const startedMarker = process.env.RESOLAY_CLEANUP_STARTED_MARKER;

test("the run reaches its tests with the instance of the run and one of its own", async ({
  request,
}) => {
  expect((await request.get(new URL("/readyz", serverUrl).href)).ok()).toBe(
    true,
  );
  if (scenario === "fail") throw new Error("the scenario fails its test");
  if (scenario === "hold") {
    if (startedMarker === undefined) throw new Error("no marker path");
    await startInstance({
      port: "any",
      publicUrl: new URL("http://127.0.0.1"),
      setupToken,
    });
    writeFileSync(startedMarker, "started");
    await new Promise(() => {});
  }
});
