import { expect, test } from "vitest";
import { suggestTeamKey } from "../src/projects.ts";

test.each([
  ["Acme", "ACM"],
  ["Résolay Labs", "RSO"],
  ["q2 team", "Q2T"],
  ["Ab", "AB"],
  ["X", null],
  ["3M", null],
  ["株式会社", null],
])("suggests a team key for %s", (name, key) => {
  expect(suggestTeamKey(name)).toBe(key);
});
