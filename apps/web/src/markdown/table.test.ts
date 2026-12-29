import { undo } from "prosemirror-history";
import { EditorState, TextSelection } from "prosemirror-state";
import { selectedRect, TableMap } from "prosemirror-tables";
import { describe, expect, test } from "vitest";
import { editingPlugins } from "./editing.ts";
import { parseMarkdown, serializeMarkdown } from "./format.ts";
import { nodes } from "./schema.ts";
import { applySlash, slashMatches, triggerAt } from "./suggest.ts";
import { tableActions, tableContext } from "./table.ts";

function stateAtCell(markdown: string, row: number, col: number): EditorState {
  const doc = parseMarkdown(markdown);
  let tablePos = -1;
  doc.descendants((node, pos) => {
    if (tablePos < 0 && node.type === nodes.table) {
      tablePos = pos;
      return false;
    }
    return true;
  });
  const table = doc.nodeAt(tablePos);
  if (!table) throw new Error("No table in document");
  const pos = tablePos + 1 + TableMap.get(table).positionAt(row, col, table);
  const base = EditorState.create({ doc, plugins: editingPlugins(null) });
  return base.apply(base.tr.setSelection(TextSelection.create(doc, pos + 1)));
}

function action(label: string) {
  const found = tableActions.find((item) => item.label === label);
  if (!found) throw new Error(`Unknown action ${label}`);
  return found.command;
}

function run(state: EditorState, label: string): EditorState {
  let next: EditorState | null = null;
  const ran = action(label)(state, (tr) => {
    next = state.apply(tr);
  });
  expect(ran).toBe(true);
  if (!next) throw new Error(`Action ${label} did not dispatch`);
  return next;
}

function roundTrips(state: EditorState): string {
  const markdown = serializeMarkdown(state.doc);
  expect(state.doc.eq(parseMarkdown(markdown))).toBe(true);
  return markdown;
}

const sample = [
  "| H1 | H2 |",
  "| :--- | ---: |",
  "| A1 | A2 |",
  "| B1 | B2 |",
].join("\n");

describe("table commands", () => {
  test("add row above and below preserve alignment, use ordinary cells, and place cursor", () => {
    const above = run(stateAtCell(sample, 1, 1), "Add row above");
    expect(roundTrips(above)).toBe(
      [
        "| H1 | H2 |",
        "| :--- | ---: |",
        "|  |  |",
        "| A1 | A2 |",
        "| B1 | B2 |",
      ].join("\n"),
    );
    expect(selectedRect(above)).toMatchObject({ top: 1, left: 1 });
    expect(above.selection.$from.parent.type).toBe(nodes.tableCell);
    expect(above.selection.$from.parent.attrs.align).toBe("right");

    const belowHeader = run(stateAtCell(sample, 0, 0), "Add row below");
    expect(roundTrips(belowHeader)).toBe(
      [
        "| H1 | H2 |",
        "| :--- | ---: |",
        "|  |  |",
        "| A1 | A2 |",
        "| B1 | B2 |",
      ].join("\n"),
    );
    expect(selectedRect(belowHeader)).toMatchObject({ top: 1, left: 0 });
    expect(belowHeader.selection.$from.parent.type).toBe(nodes.tableCell);
    expect(belowHeader.selection.$from.parent.attrs.align).toBe("left");
  });

  test("add column before and after create header cells in row 0 even on header-only tables", () => {
    const headerOnly = "| H1 | H2 |\n| --- | --- |";
    const before = run(stateAtCell(headerOnly, 0, 0), "Add column before");
    expect(roundTrips(before)).toBe("|  | H1 | H2 |\n| --- | --- | --- |");
    expect(selectedRect(before)).toMatchObject({ top: 0, left: 0 });
    expect(before.selection.$from.parent.type).toBe(nodes.tableHeader);

    const after = run(stateAtCell(headerOnly, 0, 1), "Add column after");
    expect(roundTrips(after)).toBe("| H1 | H2 |  |\n| --- | --- | --- |");
    expect(selectedRect(after)).toMatchObject({ top: 0, left: 2 });
    expect(after.selection.$from.parent.type).toBe(nodes.tableHeader);

    const inBody = run(stateAtCell(sample, 1, 0), "Add column after");
    expect(roundTrips(inBody)).toBe(
      [
        "| H1 |  | H2 |",
        "| :--- | --- | ---: |",
        "| A1 |  | A2 |",
        "| B1 |  | B2 |",
      ].join("\n"),
    );
    expect(selectedRect(inBody)).toMatchObject({ top: 1, left: 1 });
    expect(inBody.selection.$from.parent.type).toBe(nodes.tableCell);
  });

  test("align column updates all cells in the column and round-trips", () => {
    const centered = run(stateAtCell(sample, 1, 0), "Center");
    expect(roundTrips(centered)).toBe(
      ["| H1 | H2 |", "| :---: | ---: |", "| A1 | A2 |", "| B1 | B2 |"].join(
        "\n",
      ),
    );
    expect(tableContext(centered)?.align).toBe("center");

    const left = run(stateAtCell(sample, 2, 1), "Left");
    expect(roundTrips(left)).toBe(
      ["| H1 | H2 |", "| :--- | :--- |", "| A1 | A2 |", "| B1 | B2 |"].join(
        "\n",
      ),
    );

    const right = run(stateAtCell(sample, 0, 0), "Right");
    expect(roundTrips(right)).toBe(
      ["| H1 | H2 |", "| ---: | ---: |", "| A1 | A2 |", "| B1 | B2 |"].join(
        "\n",
      ),
    );
  });

  test("header row cannot be deleted or have a row added above it", () => {
    const header = stateAtCell(sample, 0, 0);
    expect(action("Add row above")(header)).toBe(false);
    expect(action("Delete row")(header)).toBe(false);
    const labels = tableContext(header)?.actions.map((item) => item.label);
    expect(labels).not.toContain("Add row above");
    expect(labels).not.toContain("Delete row");
  });

  test("delete row removes a body row and keeps cursor in a sensible cell", () => {
    const deleted = run(stateAtCell(sample, 2, 1), "Delete row");
    expect(roundTrips(deleted)).toBe(
      ["| H1 | H2 |", "| :--- | ---: |", "| A1 | A2 |"].join("\n"),
    );
    expect(selectedRect(deleted)).toMatchObject({ top: 1, left: 1 });
  });

  test("delete column removes a column and refuses the last column", () => {
    const deleted = run(stateAtCell(sample, 1, 0), "Delete column");
    expect(roundTrips(deleted)).toBe(
      ["| H2 |", "| ---: |", "| A2 |", "| B2 |"].join("\n"),
    );
    expect(selectedRect(deleted)).toMatchObject({ top: 1, left: 0 });
    expect(action("Delete column")(deleted)).toBe(false);
    expect(
      tableContext(deleted)?.actions.map((item) => item.label),
    ).not.toContain("Delete column");
  });

  test("delete table removes the table when alone or with surrounding text", () => {
    const alone = run(stateAtCell(sample, 1, 0), "Delete table");
    expect(roundTrips(alone)).toBe("");
    expect(tableContext(alone)).toBeNull();

    const surrounded = run(
      stateAtCell(`Before\n\n${sample}\n\nAfter`, 0, 1),
      "Delete table",
    );
    expect(roundTrips(surrounded)).toBe("Before\n\nAfter");
  });

  test("one undo takes back one command", () => {
    const start = stateAtCell(sample, 1, 0);
    const after = run(start, "Add column after");
    let undone: EditorState | null = null;
    expect(
      undo(after, (tr) => {
        undone = after.apply(tr);
      }),
    ).toBe(true);
    if (!undone) throw new Error("Undo did not dispatch");
    expect(serializeMarkdown((undone as EditorState).doc)).toBe(sample);
  });

  test("slash menu in an empty cell offers applicable table commands and runs them", () => {
    const emptyCell = "| H1 | H2 |\n| --- | --- |\n|  | A2 |";
    const typed = stateAtCell(emptyCell, 1, 0);
    const withSlash = typed.apply(typed.tr.insertText("/col"));
    const trigger = triggerAt(withSlash);
    if (!trigger) throw new Error("Expected slash trigger");
    const matches = slashMatches(trigger.query, withSlash);
    expect(matches.map((item) => item.label)).toEqual([
      "Add column before",
      "Add column after",
      "Align column left",
      "Align column center",
      "Align column right",
      "Delete column",
    ]);
    const item = matches[1];
    if (!item) throw new Error("Expected Add column after item");
    const tr = applySlash(withSlash, trigger, item);
    if (!tr) throw new Error("Expected slash transaction");
    const after = withSlash.apply(tr);
    expect(roundTrips(after)).toBe(
      "| H1 |  | H2 |\n| --- | --- | --- |\n|  |  | A2 |",
    );
  });
});
