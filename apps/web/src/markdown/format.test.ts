import { describe, expect, test } from "vitest";
import { corpus } from "./corpus/index.ts";
import { parseMarkdown, serializeMarkdown } from "./format.ts";

const loadAndSave = (markdown: string) =>
  serializeMarkdown(parseMarkdown(markdown));

describe("every corpus file", () => {
  test.each(corpus)(
    "%s reaches a fixed point after one load and save",
    (_, source) => {
      const saved = loadAndSave(source);
      expect(loadAndSave(saved)).toBe(saved);
    },
  );

  test.each(corpus)(
    "%s keeps its document through one load and save",
    (_, source) => {
      const loaded = parseMarkdown(source);
      expect(parseMarkdown(serializeMarkdown(loaded)).toJSON()).toEqual(
        loaded.toJSON(),
      );
    },
  );
});
