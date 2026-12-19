import { describe, expect, test } from "vitest";
import { contrast, declarations, rootBlock } from "./color-contrast.ts";
import styles from "./styles.css?raw";

const light = declarations(rootBlock(styles));
const darkMedia = styles.slice(
  styles.indexOf("@media (prefers-color-scheme: dark)"),
);
const dark = new Map([...light, ...declarations(rootBlock(darkMedia))]);

const rules = [
  {
    rule: "the primary button label reaches 4.5:1 on the primary fill",
    foreground: "--primary-ink",
    backgrounds: ["--primary"],
    least: 4.5,
  },
  {
    rule: "accent text reaches 4.5:1 on the surface, canvas, hover and tint",
    foreground: "--accent-text",
    backgrounds: ["--surface", "--canvas", "--hover", "--tint"],
    least: 4.5,
  },
  {
    rule: "muted text reaches 4.5:1 on the surface, canvas, hover and tint",
    foreground: "--ink-muted",
    backgrounds: ["--surface", "--canvas", "--hover", "--tint"],
    least: 4.5,
  },
  {
    rule: "the focus ring reaches 3:1 against the surface, canvas and tint",
    foreground: "--focus",
    backgrounds: ["--surface", "--canvas", "--tint"],
    least: 3,
  },
  {
    rule: "the primary fill as a boundary reaches 3:1 against the surface, canvas and tint",
    foreground: "--primary",
    backgrounds: ["--surface", "--canvas", "--tint"],
    least: 3,
  },
  {
    rule: "the Inbox unread count reaches 4.5:1 as primary ink on the focus color",
    foreground: "--primary-ink",
    backgrounds: ["--focus"],
    least: 4.5,
  },
];

for (const [theme, tokens] of [
  ["light", light],
  ["dark", dark],
] as const) {
  describe(`the ${theme} theme`, () => {
    test.each(rules)("$rule", ({ foreground, backgrounds, least }) => {
      for (const background of backgrounds) {
        expect(
          contrast(tokens, foreground, background),
          `${foreground} on ${background}`,
        ).toBeGreaterThanOrEqual(least);
      }
    });
  });
}
