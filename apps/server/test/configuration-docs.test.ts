import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { environmentVariables } from "../src/config.ts";

const configurationPage = readFileSync(
  new URL("../../../docs/install/configuration.md", import.meta.url),
  "utf8",
);

test("the configuration page has one table row for each variable the server reads", () => {
  const documented = [...configurationPage.matchAll(/^\| `([A-Z_]+)`/gm)].map(
    ([, name]) => name,
  );
  expect(documented).toEqual(environmentVariables);
});
