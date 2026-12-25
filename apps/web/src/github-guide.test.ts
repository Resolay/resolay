import { expect, test } from "vitest";
import guide from "../../../docs/integrations/github.md?raw";
import { boundary } from "./screens/github.tsx";

test("the setup guide says who sees pull requests in the words of the GitHub page", () => {
  expect(guide).toContain(boundary);
});
