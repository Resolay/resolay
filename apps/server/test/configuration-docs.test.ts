import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { environmentVariables } from "../src/config.ts";
import {
  defaultRequestBodyMaxBytes,
  oauthFormBodyMaxBytes,
} from "../src/http/request-body-limit.ts";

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

test("the configuration page documents both request body limits, the 413 refusal and connection closure", () => {
  const requestSize = configurationPage
    .split("## Request size\n")[1]
    ?.split("\n## ")[0];
  expect(requestSize).toContain(
    `${defaultRequestBodyMaxBytes / 1024 ** 2} MiB`,
  );
  expect(requestSize).toContain(
    `${oauthFormBodyMaxBytes / 1024} KiB under \`/oauth/\``,
  );
  expect(requestSize).toContain("refuses a larger body with `413`");
  expect(requestSize).toContain("closes the connection");
});
