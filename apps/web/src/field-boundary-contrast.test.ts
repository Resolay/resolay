import { expect, test } from "vitest";
import { contrast, declarations, rootBlock } from "./color-contrast.ts";
import styles from "./styles.css?raw";

const light = declarations(rootBlock(styles));
const dark = new Map([
  ...light,
  ...declarations(
    rootBlock(
      styles.slice(styles.indexOf("@media (prefers-color-scheme: dark)")),
    ),
  ),
]);

test.each([
  ["light", light],
  ["dark", dark],
] as const)(
  "%s field boundaries reach 3:1 against canvas and surface",
  (_theme, tokens) => {
    for (const surface of ["--canvas", "--surface"]) {
      expect(
        contrast(tokens, "--field-boundary", surface),
      ).toBeGreaterThanOrEqual(3);
    }
  },
);
