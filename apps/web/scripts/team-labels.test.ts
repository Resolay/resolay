import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@typescript/typescript6";
import { expect, test } from "vitest";

const allowedFiles = [
  "/screens/initiative-create.tsx",
  "/screens/initiative.tsx",
  "/screens/initiatives.tsx",
  "/screens/outcome.tsx",
  "/screens/outcomes.tsx",
  "/shell/outcome-create-dialog.tsx",
];
const allowedLabels: Record<string, readonly string[]> = {
  "/activity.ts": ["project", "a project"],
  "/changes.ts": [
    "removed the task from project",
    "removed the task from a project",
    "added the task to project",
    "added the task to a project",
  ],
  "/oauth-consent.ts": [
    "create and update tasks, projects, initiatives, milestones, and task labels; create and settle commitments",
  ],
  "/screens/commitments.tsx": [
    "The commitments of this project changed, so yours was not saved. Your draft is kept. Look at the current ones, then save again.",
    "The project is archived, so nothing was saved.",
    "Everyone who can open this project, now or later, reads this text. A commitment can be settled, but never edited or deleted.",
    "No open commitments. A commitment is what this project itself promises, in its own words.",
  ],
  "/screens/delete-team.tsx": [
    "Projects to delete with this team",
    "Shared projects",
    "Restore the other teams from Recently deleted and remove them from this project first.",
    "You can restore the team and its projects for 30 days in Teams > Recently deleted. After that, its projects, tasks, comments and settings will be permanently removed.",
  ],
  "/outcome-cache.ts": ["The latest project could not load."],
  "/screens/inbox.tsx": ["Project updates could not load."],
  "/screens/members.tsx": [
    "Checking tasks and projects…",
    "to  ·  open task you can read.   project you can read.",
  ],
  "/screens/outcome-updates.tsx": [
    "Connect to the internet to see project updates.",
    "Project updates could not load.",
    "Everyone who can open this project can read this, also people who join later.",
    "This project is archived",
  ],
  "/screens/team.tsx": ["Projects"],
  "/screens/teams.tsx": [
    "Previous members, including agents, will regain access. The team will take part in its projects again. Webhooks and channels will stay paused until someone turns them on.",
  ],
  "/screens/team-access.tsx": [
    "Everyone in the workspace can then read every task, comment and history entry of this team, older ones included, every shared view, and every project it takes part in.",
    "Projects everyone can then read",
    "This team takes part in no project.",
  ],
  "/shell-keys.ts": ["project", "projects"],
  "/screens/task.tsx": [
    "Project",
    "Project:",
    "Change project…",
    "No project",
    "The task may leave its project if the destination team does not participate.",
    "The task leaves the project .",
  ],
  "/task-undo.ts": ["project"],
  "/ui/task-filters.tsx": ["Project", "No project"],
  "/ui/task-key-menu.tsx": [
    "Some tasks leave their project.",
    "Project",
    "No project",
  ],
  "/ui/task-compose-dialog.tsx": [
    "Project",
    "No project",
    "Project unavailable",
  ],
  "/ui/command-palette.tsx": ["Find a project"],
  "/shell/app-shell.tsx": ["Projects"],
  "/shell/command-host.tsx": [
    "Create project",
    "projects",
    "Go to Projects",
    "Go to project:",
    "Projects",
  ],
  "/ui/shortcut-help.tsx": [
    "Go to Projects",
    "Change project",
    "Manual move, status, priority, assignee, delegate, due date, project or label change, marking a duplicate, archiving selected tasks, or Inbox archive or snooze",
  ],
};
const visibleProperties = new Set([
  "label",
  "title",
  "description",
  "hint",
  "legend",
]);

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(path) && !path.endsWith(".test.ts") ? [path] : [];
  });
}

function violationsIn(file: string, content: string): string[] {
  const violations: string[] = [];
  const source = ts.createSourceFile(
    file,
    content,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  function visit(node: ts.Node) {
    if (!node.parent) {
      ts.forEachChild(node, visit);
      return;
    }
    const parent = ts.isJsxExpression(node.parent)
      ? node.parent.parent
      : node.parent;
    const isAttribute =
      ts.isJsxAttribute(parent) &&
      visibleProperties.has(parent.name.getText(source));
    const isProperty =
      ts.isPropertyAssignment(parent) &&
      visibleProperties.has(parent.name.getText(source));
    const text =
      ts.isJsxText(node) ||
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node)
        ? node.text
        : ts.isTemplateExpression(node)
          ? node.head.text +
            node.templateSpans.map((span) => span.literal.text).join("")
          : "";
    if (
      (ts.isJsxText(node) ||
        isAttribute ||
        isProperty ||
        (ts.isPropertyAssignment(parent) && /^projects?$/i.test(text)) ||
        /\s/.test(text)) &&
      /\bprojects?\b/i.test(text)
    ) {
      const line =
        source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      const allowed = Object.entries(allowedLabels).some(
        ([path, labels]) => file.endsWith(path) && labels.includes(text.trim()),
      );
      if (!allowed) violations.push(`${file}:${line}: ${text.trim()}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return violations;
}

test("single-word property values are checked as visible labels", () => {
  expect(
    violationsIn("labels.ts", 'const labels = { project: "Projects" };'),
  ).toEqual(["labels.ts:1: Projects"]);
  expect(
    violationsIn("labels.ts", 'const labels = { project: "Teams" };'),
  ).toEqual([]);
});

const root = fileURLToPath(new URL("../src", import.meta.url));
const filesByDirectory = Map.groupBy(sourceFiles(root), (file) => {
  const [directory = ".", child] = relative(root, file).split(sep);
  return child ? directory : ".";
});

test.each([...filesByDirectory])(
  "visible labels call the existing unit a team in %s",
  (_, files) => {
    const violations = files.flatMap((file) =>
      allowedFiles.some((path) => file.endsWith(path))
        ? []
        : violationsIn(file, readFileSync(file, "utf8")),
    );
    expect(violations).toEqual([]);
  },
);
