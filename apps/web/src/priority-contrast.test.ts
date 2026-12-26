import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { contrast, themes } from "./color-contrast.ts";
import styles from "./styles.css?raw";
import { PriorityIcon } from "./ui/priority.tsx";

const { light, dark } = themes(styles);

test("no priority has a named dash glyph that reaches 3:1 on row and card surfaces", () => {
  const glyph = renderToStaticMarkup(
    createElement(PriorityIcon, { priority: 0 }),
  );
  expect(glyph).toContain('aria-label="No priority"');
  expect(glyph).toContain('stroke="currentColor"');
  expect(glyph).not.toContain('fill="var(--line)"');
  for (const tokens of [light, dark]) {
    for (const surface of ["--surface", "--hover", "--canvas"]) {
      expect(contrast(tokens, "--ink-muted", surface)).toBeGreaterThanOrEqual(
        3,
      );
    }
  }
});

test("low and medium priority retain distinct active and inactive bars", () => {
  for (const priority of [3, 4] as const) {
    const glyph = renderToStaticMarkup(
      createElement(PriorityIcon, { priority }),
    );
    expect(glyph).toContain('fill="currentColor"');
    expect(glyph).toContain('fill="var(--line)"');
  }
});
