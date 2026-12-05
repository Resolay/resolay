import { expect, test } from "vitest";
import { findComments } from "./check-comments.ts";

function commentsIn(source: string, fileName = "sample.ts"): string[] {
  return findComments(fileName, source).map((comment) => comment.text);
}

test("reports line, block, and doc comments wherever they sit", () => {
  const source = `
/** documented */
const a = 1; // trailing
/* block */ const b = 2;
function f() {
  // inside an empty body
}
`;
  expect(commentsIn(source)).toEqual([
    "/** documented */",
    "// trailing",
    "/* block */",
    "// inside an empty body",
  ]);
});

test("reports the line and column of a comment", () => {
  expect(findComments("sample.ts", "const a = 1;\n  // here")).toEqual([
    { line: 2, column: 3, text: "// here" },
  ]);
});

test("ignores comment markers inside strings, templates, and regular expressions", () => {
  const source = `
const url = "https://example.com/*path*/";
const template = \`// \${url} /* still text */\`;
const pattern = /\\/\\/ not a comment/;
`;
  expect(commentsIn(source)).toEqual([]);
});

test("ignores JSX text but reports JSX comments", () => {
  const source = "export const view = <p>// shown as text {/* hidden */}</p>;";
  expect(commentsIn(source, "view.tsx")).toEqual(["/* hidden */"]);
});

test("reports a bare @ts-expect-error that gives no reason", () => {
  expect(commentsIn("// @ts-expect-error\nconst a: string = 1;")).toEqual([
    "// @ts-expect-error",
  ]);
});

test("allows a shebang and tool directives", () => {
  const source = `#!/usr/bin/env node
// @ts-expect-error the fixture assigns a number on purpose
const a: string = 1;
// biome-ignore lint/suspicious/noExplicitAny: fixture
let b: any;
`;
  expect(commentsIn(source)).toEqual([]);
});
