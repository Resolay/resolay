import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import ts from "@typescript/typescript6";

export type Comment = { line: number; column: number; text: string };

const scannedFile = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

const allowedDirectives = [
  /^\/\/\s*@ts-expect-error\s+\S/,
  /^\/[/*]\s*biome-ignore(?:-all|-start|-end)?\b/,
];

const commentKinds = new Set([
  ts.SyntaxKind.SingleLineCommentTrivia,
  ts.SyntaxKind.MultiLineCommentTrivia,
]);

export function findComments(fileName: string, text: string): Comment[] {
  const sourceFile = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    sourceFile.languageVariant,
  );
  const comments = new Map<number, Comment>();
  for (const token of leafTokens(sourceFile, sourceFile)) {
    const triviaEnd = token.getStart(sourceFile);
    scanner.setText(text, token.pos, triviaEnd - token.pos);
    for (
      let kind = scanner.scan();
      kind !== ts.SyntaxKind.EndOfFileToken;
      kind = scanner.scan()
    ) {
      const commentText = scanner.getTokenText();
      if (commentKinds.has(kind) && !isAllowedDirective(commentText)) {
        const start = scanner.getTokenStart();
        const { line, character } =
          sourceFile.getLineAndCharacterOfPosition(start);
        comments.set(start, {
          line: line + 1,
          column: character + 1,
          text: commentText,
        });
      }
    }
  }
  return [...comments.values()];
}

function* leafTokens(
  node: ts.Node,
  sourceFile: ts.SourceFile,
): Generator<ts.Node> {
  if (node.kind === ts.SyntaxKind.JSDoc) return;
  const children = node.getChildren(sourceFile);
  if (children.length === 0) yield node;
  for (const child of children) yield* leafTokens(child, sourceFile);
}

function isAllowedDirective(commentText: string): boolean {
  return allowedDirectives.some((directive) => directive.test(commentText));
}

function sourceFilesInRepository(): string[] {
  const listing = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { encoding: "utf8" },
  );
  return listing
    .split("\0")
    .filter((path) => scannedFile.test(path) && existsSync(path));
}

function main(): void {
  const violations = sourceFilesInRepository().flatMap((path) =>
    findComments(path, readFileSync(path, "utf8")).map(
      (comment) =>
        `${path}:${comment.line}:${comment.column} ${comment.text.split("\n", 1)[0]}`,
    ),
  );
  if (violations.length === 0) return;
  process.stderr.write(
    `${violations.join("\n")}\n\n${violations.length} comment(s) found. Express the intent in names, types, or tests instead.\n`,
  );
  process.exitCode = 1;
}

if (import.meta.main) main();
