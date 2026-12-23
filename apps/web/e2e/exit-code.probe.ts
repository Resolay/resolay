import { expect, test } from "@playwright/test";

test("fails, so that a run shows the exit code of a failed test", () => {
  expect("this test").toBe("passing");
});
