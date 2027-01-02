import { readdirSync, readFileSync } from "node:fs";
import ts from "@typescript/typescript6";

const actions = new Set([
  "click",
  "dblclick",
  "tap",
  "press",
  "type",
  "fill",
  "check",
  "uncheck",
  "selectOption",
  "focus",
  "blur",
  "goto",
  "reload",
  "fastForward",
  "runFor",
  "setWorkerOffline",
  "resizeApp",
  "clickAfterSessionEnds",
]);

export function checkTestWaits(source: string) {
  const file = ts.createSourceFile(
    "test.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const errors: string[] = [];
  function report(node: ts.Node, message: string) {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart());
    errors.push(`${line + 1} ${message}`);
  }
  function inspect(node: ts.Node, repeated = false, named = false) {
    if (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node))
      named = /^(suffix|tag|key|handle|name|title)$/.test(node.name.getText());
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText() === "key" &&
      ts.isStringLiteral(node.initializer) &&
      ts.isPropertyAssignment(node.parent.parent) &&
      node.parent.parent.name.getText() === "body" &&
      !ts.findAncestor(
        node,
        (parent) =>
          ts.isArrowFunction(parent) &&
          parent.parameters.some((arg) =>
            arg.name.getText().includes("emptyWorkspace"),
          ),
      )
    )
      report(node, "Use uniqueSuffix or emptyWorkspace for team keys.");
    const counter =
      ts.isBinaryExpression(node) && node.operatorToken.getText() === "-="
        ? node.left
        : (ts.isPrefixUnaryExpression(node) ||
            ts.isPostfixUnaryExpression(node)) &&
          node.operator === ts.SyntaxKind.MinusMinusToken &&
          node.operand;
    if (counter && ts.isIdentifier(counter)) {
      const fn = ts.findAncestor(node, ts.isFunctionLike);
      if (fn?.parameters.some((arg) => arg.name.getText() === "request"))
        report(node, "Track in-flight requests with a Set or watchReads.");
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee)) {
        const name = callee.name.text;
        if (
          (name === "poll" ||
            name === "toPass" ||
            /^to(Be|Have|Contain)/.test(name)) &&
          /^expect\b/.test(callee.getText())
        ) {
          const options = node.arguments.at(-1);
          if (options && ts.isObjectLiteralExpression(options))
            for (const option of options.properties)
              if (
                ts.isPropertyAssignment(option) &&
                option.name.getText() === "timeout" &&
                ts.isNumericLiteral(option.initializer) &&
                Number(option.initializer.text) < 5000
              )
                report(option, "Use the default assertion timeout.");
        }
        if (name === "setOffline")
          report(node, "Use setWorkerOffline for the page and its worker.");
        if (name === "waitForTimeout")
          report(node, "Wait for the event that allows the test to continue.");
        const [state] = node.arguments;
        if (
          name === "waitForLoadState" &&
          state &&
          ts.isStringLiteralLike(state) &&
          state.text === "networkidle"
        )
          report(node, "Wait for a specific response or UI state.");
        if (repeated && actions.has(name))
          report(node, "Keep actions outside toPass and poll.");
        if (name === "toPass" || name === "poll") repeated = true;
      }
      if (repeated && ts.isIdentifier(callee) && actions.has(callee.text))
        report(node, "Keep actions outside toPass and poll.");
      if (named && ts.isIdentifier(callee) && callee.text === "randomBytes")
        report(node, "Use uniqueSuffix for names shared by tests.");
      if (
        ts.isIdentifier(callee) &&
        callee.text === "setTimeout" &&
        node.arguments[1] &&
        node.arguments[1].getText() !== "0"
      )
        report(node, "Wait for an event or hold the request.");
    }
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      let previous = false;
      let resized = false;
      let expired = false;
      let loading = false;
      for (const statement of node.statements) {
        let loads = false;
        let absent = false;
        let waits = /\bawait\b/.test(statement.getText());
        let reads = 0;
        let resize = false;
        let expire = false;
        function count(part: ts.Node) {
          if (ts.isFunctionLike(part) || ts.isBlock(part)) return;
          if (ts.isCallExpression(part)) {
            const name = ts.isPropertyAccessExpression(part.expression)
              ? part.expression.name.text
              : part.expression.getText();
            if (name === "boundingBox") reads++;
            if (name === "setViewportSize") resize = true;
            if (name === "clearCookies") expire = true;
            if (
              name === "goto" ||
              name === "reload" ||
              name === "openSignedIn" ||
              name === "openWithoutChanges"
            )
              loads = true;
            if (
              /^(toHaveURL|toHaveTitle|setViewportSize)$/.test(name) &&
              part.parent.parent === statement
            )
              waits = false;
            if (
              name === "toBeHidden" ||
              (name === "toHaveCount" &&
                part.arguments[0]?.getText() === "0") ||
              /\.not\s*\.toBe(Visible|Attached)$/.test(
                part.expression.getText(),
              )
            )
              absent = true;
            if (resized && (name === "boundingBox" || name === "boxesOf"))
              report(part, "Wait for navigation to adapt with resizeApp.");
            if (expired && name === "click")
              report(
                part,
                "Use clickAfterSessionEnds to hold background reads.",
              );
          }
          ts.forEachChild(part, count);
        }
        count(statement);
        if (reads > 1 || (previous && reads))
          report(statement, "Measure related elements together with boxesOf.");
        if (loading && absent)
          report(statement, "Wait for loaded content before its absence.");
        loading = loads || (loading && (absent || !waits));
        previous = reads > 0;
        resized = resize;
        expired = expire;
      }
    }
    ts.forEachChild(node, (child) => inspect(child, repeated, named));
  }
  inspect(file);
  return errors;
}

if (import.meta.main) {
  const dir = "apps/web/e2e";
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (!name.endsWith(".spec.ts")) continue;
    const path = `${dir}/${name}`;
    for (const error of checkTestWaits(readFileSync(path, "utf8"))) {
      console.error(`${path}:${error}`);
      process.exitCode = 1;
    }
  }
}
