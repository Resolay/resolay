import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

function read(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

test("the verifying page names the cosign version the release installs", () => {
  const installed = /^version=v(\S+)$/m.exec(read("install-cosign.sh"))?.[1];
  expect(installed).toBeDefined();
  expect(read("../docs/verifying-images.md")).toContain(
    `signs and verifies with cosign ${installed}.`,
  );
});
