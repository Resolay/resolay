import { expect, test } from "vitest";
import { contrast, themes } from "./color-contrast.ts";
import styles from "./styles.css?raw";

const { light, dark } = themes(styles);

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
