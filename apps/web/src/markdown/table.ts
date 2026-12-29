import {
  type Command,
  type EditorState,
  Selection,
  type Transaction,
} from "prosemirror-state";
import {
  addColumn,
  addRow,
  deleteColumn,
  deleteRow,
  deleteTable,
  isInTable,
  selectedRect,
  TableMap,
} from "prosemirror-tables";
import { type CellAlignment, nodes } from "./schema.ts";

export type TableAction = {
  label: string;
  slashLabel?: string;
  keywords: string;
  group: "add" | "align" | "delete";
  align?: Exclude<CellAlignment, null>;
  command: Command;
};

export type TableContext = {
  tablePos: number;
  align: CellAlignment;
  actions: readonly TableAction[];
};

function placeCursor(
  tr: Transaction,
  tablePos: number,
  row: number,
  col: number,
): Transaction {
  const table = tr.doc.nodeAt(tablePos);
  if (table?.type !== nodes.table) return tr;
  const map = TableMap.get(table);
  const pos =
    tablePos +
    1 +
    map.positionAt(
      Math.min(row, map.height - 1),
      Math.min(col, map.width - 1),
      table,
    );
  return tr
    .setSelection(Selection.near(tr.doc.resolve(pos + 1)))
    .scrollIntoView();
}

const addTableRow =
  (where: "above" | "below"): Command =>
  (state, dispatch) => {
    if (!isInTable(state)) return false;
    const rect = selectedRect(state);
    if (where === "above" && rect.top === 0) return false;
    if (dispatch) {
      const row = where === "above" ? rect.top : rect.bottom;
      const tr = addRow(state.tr, rect, row);
      const tablePos = rect.tableStart - 1;
      const table = tr.doc.nodeAt(tablePos);
      if (table?.type === nodes.table) {
        const map = TableMap.get(table);
        for (let col = 0; col < map.width; col++) {
          const align =
            table.nodeAt(map.positionAt(0, col, table))?.attrs.align ?? null;
          const pos = tablePos + 1 + map.positionAt(row, col, table);
          const cell = tr.doc.nodeAt(pos);
          if (
            cell &&
            (cell.type !== nodes.tableCell || cell.attrs.align !== align)
          )
            tr.setNodeMarkup(pos, nodes.tableCell, { ...cell.attrs, align });
        }
      }
      dispatch(placeCursor(tr, tablePos, row, rect.left));
    }
    return true;
  };

const addTableColumn =
  (where: "before" | "after"): Command =>
  (state, dispatch) => {
    if (!isInTable(state)) return false;
    const rect = selectedRect(state);
    if (dispatch) {
      const col = where === "before" ? rect.left : rect.right;
      const tr = addColumn(state.tr, rect, col);
      const tablePos = rect.tableStart - 1;
      const table = tr.doc.nodeAt(tablePos);
      if (table?.type === nodes.table) {
        const pos =
          tablePos + 1 + TableMap.get(table).positionAt(0, col, table);
        const cell = tr.doc.nodeAt(pos);
        if (cell && cell.type !== nodes.tableHeader)
          tr.setNodeMarkup(pos, nodes.tableHeader, cell.attrs);
      }
      dispatch(placeCursor(tr, tablePos, rect.top, col));
    }
    return true;
  };

const alignTableColumn =
  (align: Exclude<CellAlignment, null>): Command =>
  (state, dispatch) => {
    if (!isInTable(state)) return false;
    if (dispatch) {
      const rect = selectedRect(state);
      const tr = state.tr;
      for (let col = rect.left; col < rect.right; col++)
        for (let row = 0; row < rect.map.height; row++) {
          const pos =
            rect.tableStart + rect.map.positionAt(row, col, rect.table);
          const cell = tr.doc.nodeAt(pos);
          if (cell && cell.attrs.align !== align)
            tr.setNodeMarkup(pos, undefined, { ...cell.attrs, align });
        }
      dispatch(tr.scrollIntoView());
    }
    return true;
  };

const removeRow: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  if (rect.top === 0) return false;
  return (
    !dispatch ||
    deleteRow(state, (tr) =>
      dispatch(placeCursor(tr, rect.tableStart - 1, rect.top, rect.left)),
    )
  );
};

const removeColumn: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  if (rect.left === 0 && rect.right === rect.map.width) return false;
  return (
    !dispatch ||
    deleteColumn(state, (tr) =>
      dispatch(placeCursor(tr, rect.tableStart - 1, rect.top, rect.left)),
    )
  );
};

export const tableActions: readonly TableAction[] = [
  {
    label: "Add row above",
    keywords: "table insert row",
    group: "add",
    command: addTableRow("above"),
  },
  {
    label: "Add row below",
    keywords: "table insert row",
    group: "add",
    command: addTableRow("below"),
  },
  {
    label: "Add column before",
    keywords: "table insert col",
    group: "add",
    command: addTableColumn("before"),
  },
  {
    label: "Add column after",
    keywords: "table insert col",
    group: "add",
    command: addTableColumn("after"),
  },
  {
    label: "Left",
    slashLabel: "Align column left",
    keywords: "table align",
    group: "align",
    align: "left",
    command: alignTableColumn("left"),
  },
  {
    label: "Center",
    slashLabel: "Align column center",
    keywords: "table align",
    group: "align",
    align: "center",
    command: alignTableColumn("center"),
  },
  {
    label: "Right",
    slashLabel: "Align column right",
    keywords: "table align",
    group: "align",
    align: "right",
    command: alignTableColumn("right"),
  },
  {
    label: "Delete row",
    keywords: "table remove row",
    group: "delete",
    command: removeRow,
  },
  {
    label: "Delete column",
    keywords: "table remove col",
    group: "delete",
    command: removeColumn,
  },
  {
    label: "Delete table",
    keywords: "table remove",
    group: "delete",
    command: (s, d) => isInTable(s) && deleteTable(s, d),
  },
];

export function tableContext(state: EditorState): TableContext | null {
  if (!isInTable(state)) return null;
  const rect = selectedRect(state);
  const header = rect.table.nodeAt(
    rect.map.positionAt(0, rect.left, rect.table),
  );
  return {
    tablePos: rect.tableStart - 1,
    align: (header?.attrs.align as CellAlignment) ?? null,
    actions: tableActions.filter((action) => action.command(state)),
  };
}
