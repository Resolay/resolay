import { expect, test } from "vitest";
import { parseXml } from "../src/auth/sso/xml.ts";

test("a well-formed document is read", () => {
  const root = parseXml('<r a="b"><!-- c --><d>e</d></r>');
  expect(root?.localName).toBe("r");
  expect(root?.getAttribute("a")).toBe("b");
  expect(root?.textContent).toBe("e");
});

test.each([
  "",
  "a",
  "<r>",
  "<r></s>",
  "<r><!-- a</r>",
  "<r a=b></r>",
  "<r a='1' a='2'></r>",
  "<r>&a;</r>",
  "<!DOCTYPE r><r></r>",
])("the document %j is refused", (xml) => {
  expect(parseXml(xml)).toBeNull();
});

test("the work for a refused document is not above that for a well-formed one", () => {
  const fastest = (part: string) => {
    const xml = `<r>${part.repeat(8_000)}</r>`;
    return Math.min(
      ...Array.from({ length: 5 }, () => {
        const start = performance.now();
        parseXml(xml);
        return performance.now() - start;
      }),
    );
  };
  expect(fastest("<!--") / fastest("<a/>")).toBeLessThan(4);
});
