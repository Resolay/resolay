import {
  baseKeymap,
  chainCommands,
  newlineInCode,
  setBlockType,
  toggleMark,
  wrapIn,
} from "prosemirror-commands";
import { closeHistory, history, redo, undo } from "prosemirror-history";
import {
  InputRule,
  inputRules,
  textblockTypeInputRule,
  undoInputRule,
  wrappingInputRule,
} from "prosemirror-inputrules";
import { keymap } from "prosemirror-keymap";
import {
  Fragment,
  type MarkType,
  type Node,
  type ResolvedPos,
} from "prosemirror-model";
import {
  liftListItem,
  sinkListItem,
  splitListItem,
  wrapInList,
} from "prosemirror-schema-list";
import {
  type Command,
  EditorState,
  Plugin,
  Selection,
  type Transaction,
} from "prosemirror-state";
import {
  addRowAfter,
  goToNextCell,
  isInTable,
  tableEditing,
} from "prosemirror-tables";
import { composing } from "../shell-keys.ts";
import { marks, nodes } from "./schema.ts";

function enclosingListItem(
  $pos: ResolvedPos,
): { node: Node; pos: number } | null {
  const depth = $pos.depth - 1;
  if (depth < 1 || $pos.node(depth).type !== nodes.listItem) return null;
  if ($pos.index(depth) !== 0) return null;
  return { node: $pos.node(depth), pos: $pos.before(depth) };
}

function markListAsChecklist(tr: Transaction, checked = false): Transaction {
  let anchor: ResolvedPos | null = null;
  const nearestList = ($pos: ResolvedPos) => {
    for (let depth = $pos.depth; depth > 0; depth--) {
      if ($pos.node(depth).type === nodes.bulletList) return depth;
    }
    return 0;
  };
  if (nearestList(tr.selection.$from) > 0) anchor = tr.selection.$from;
  if (anchor === null) {
    tr.doc.nodesBetween(tr.selection.from, tr.selection.to, (node, pos) => {
      if (anchor === null && node.isTextblock) {
        const candidate = tr.doc.resolve(pos + 1);
        if (nearestList(candidate) > 0) anchor = candidate;
      }
    });
  }
  if (anchor === null) return tr;
  const depth = nearestList(anchor);
  const listPos = anchor.before(depth);
  const positions: number[] = [];
  anchor.node(depth).forEach((item, offset) => {
    const pos = listPos + 1 + offset;
    if (
      item.attrs.checked === null &&
      pos < tr.selection.to &&
      pos + item.nodeSize > tr.selection.from
    )
      positions.push(pos);
    else if (
      item.attrs.checked === null &&
      tr.selection.empty &&
      pos < tr.selection.from &&
      pos + item.nodeSize > tr.selection.from
    )
      positions.push(pos);
  });
  for (const pos of positions) tr.setNodeMarkup(pos, undefined, { checked });
  return tr;
}

export const toBulletList: Command = wrapInList(nodes.bulletList, {
  bullet: "-",
});

export const toOrderedList: Command = wrapInList(nodes.orderedList);

export const toChecklist: Command = (state, dispatch) => {
  const item = enclosingListItem(state.selection.$from);
  if (item !== null) {
    dispatch?.(
      state.tr.setNodeMarkup(item.pos, undefined, {
        checked: item.node.attrs.checked === null ? false : null,
      }),
    );
    return true;
  }
  return toBulletList(
    state,
    dispatch && ((tr) => dispatch(markListAsChecklist(tr))),
  );
};

export const toHeading = (level: number): Command =>
  setBlockType(nodes.heading, { level });

export const toQuote: Command = wrapIn(nodes.blockquote);

export const toCodeBlock: Command = setBlockType(nodes.codeBlock);

const startCodeFence = new Plugin({
  props: {
    handleKeyDown(view, event) {
      if (
        event.key !== "Enter" ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        composing(event) ||
        view.composing
      )
        return false;
      const { state } = view;
      const { $from, empty } = state.selection;
      if (
        !empty ||
        $from.parent.type !== nodes.paragraph ||
        $from.parentOffset !== $from.parent.content.size
      )
        return false;
      const match = /^```[ \t]*([^\s`]+)?[ \t]*$/.exec(
        $from.parent.textContent,
      );
      if (match?.[0].length !== $from.parentOffset) return false;
      const tr = runAfter(
        state.tr.delete($from.start(), $from.pos),
        setBlockType(nodes.codeBlock, { params: match[1] ?? "" }),
      );
      if (tr === null) return false;
      view.dispatch(closeHistory(tr).scrollIntoView());
      return true;
    },
  },
});

function insertBlocks(blocks: Node[], cursorBlock: number): Command {
  return (state, dispatch) => {
    const { $from } = state.selection;
    if (!$from.parent.isTextblock || $from.depth === 0) return false;
    const container = $from.node(-1);
    const index = $from.index(-1);
    const content = Fragment.fromArray(blocks);
    const replaceEmpty =
      $from.parent.content.size === 0 &&
      container.canReplace(index, index + 1, content);
    if (!replaceEmpty && !container.canReplace(index + 1, index + 1, content)) {
      return false;
    }
    if (dispatch) {
      const start = replaceEmpty ? $from.before() : $from.after();
      const tr = replaceEmpty
        ? state.tr.replaceWith($from.before(), $from.after(), content)
        : state.tr.insert($from.after(), content);
      const cursorAt = blocks
        .slice(0, cursorBlock)
        .reduce((pos, block) => pos + block.nodeSize, start);
      tr.setSelection(Selection.near(tr.doc.resolve(cursorAt + 1)));
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

export const insertDivider: Command = insertBlocks(
  [nodes.horizontalRule.create(), nodes.paragraph.create()],
  1,
);

function emptyTable(columns: number, bodyRows: number): Node {
  const row = (cell: typeof nodes.tableCell) =>
    nodes.tableRow.create(
      null,
      Array.from({ length: columns }, () => cell.create()),
    );
  return nodes.table.create(null, [
    row(nodes.tableHeader),
    ...Array.from({ length: bodyRows }, () => row(nodes.tableCell)),
  ]);
}

export const insertTable: Command = insertBlocks(
  [emptyTable(3, 2), nodes.paragraph.create()],
  0,
);

export function runAfter(
  tr: Transaction,
  command: Command,
): Transaction | null {
  const base = EditorState.create({ doc: tr.doc, selection: tr.selection });
  const ran: Transaction[] = [];
  if (!command(base, (next) => ran.push(next))) return null;
  const [result] = ran;
  if (result === undefined) return null;
  for (const step of result.steps) tr.step(step);
  return tr.setSelection(Selection.fromJSON(tr.doc, result.selection.toJSON()));
}

function commandRule(pattern: RegExp, command: Command): InputRule {
  return new InputRule(pattern, (state, _match, start, end) =>
    runAfter(state.tr.delete(start, end), command),
  );
}

function markRule(marker: string, type: MarkType): InputRule {
  const char = marker.charAt(0).replace(/[*~]/, "\\$&");
  const delimiter = char.repeat(marker.length);
  const wordBefore = char === "`" ? "" : "\\w";
  const pattern = new RegExp(
    `(?<![${char}${wordBefore}])${delimiter}([^${char}\\s](?:[^${char}]*[^${char}\\s])?)${delimiter}$`,
  );
  const run = (state: EditorState, _: unknown, start: number, end: number) => {
    const tr = state.tr
      .delete(end - (marker.length - 1), end)
      .delete(start, start + marker.length);
    state.doc.nodesBetween(start, end, (node, pos) => {
      if (type !== marks.code || node.type !== nodes.mention) return;
      const at = tr.mapping.map(pos);
      const text = state.schema.text(`@${node.attrs.handle}`, node.marks);
      tr.replaceWith(at, at + 1, text);
    });
    return tr
      .addMark(start, tr.mapping.map(end), type.create())
      .removeStoredMark(type);
  };
  return new InputRule(pattern, run, { inCodeMark: type !== marks.code });
}

const checklistShortcuts = inputRules({
  rules: [
    new InputRule(/^(- )?\[([ xX]?)\]\s$/, (state, match, start, end) => {
      const item = enclosingListItem(state.doc.resolve(start));
      const checked = match[2]?.toLowerCase() === "x";
      if (match[1] && item === null) return null;
      const tr = state.tr.delete(start, end);
      if (item !== null)
        return tr.setNodeMarkup(item.pos, undefined, { checked });
      const list = runAfter(tr, toBulletList);
      return list === null ? null : markListAsChecklist(list, checked);
    }),
  ],
});

const markdownShortcuts = inputRules({
  rules: [
    markRule("**", marks.strong),
    markRule("*", marks.em),
    markRule("_", marks.em),
    markRule("~", marks.strike),
    markRule("`", marks.code),
    textblockTypeInputRule(/^(#{1,4})\s$/, nodes.heading, (match) => ({
      level: match[1]?.length ?? 1,
    })),
    wrappingInputRule(/^\s*([-+*])\s$/, nodes.bulletList, (match) => ({
      bullet: match[1],
    })),
    wrappingInputRule(
      /^(\d+)\.\s$/,
      nodes.orderedList,
      (match) => ({ order: Number(match[1]) }),
      (match, node) =>
        node.childCount + Number(node.attrs.order) === Number(match[1]),
    ),
    wrappingInputRule(/^\s*>\s$/, nodes.blockquote),
    commandRule(/^___$/, insertDivider),
    commandRule(/^\|--$/, insertTable),
  ],
});

const splitItem: Command = (state, dispatch) => {
  const item = enclosingListItem(state.selection.$from);
  return splitListItem(
    nodes.listItem,
    item !== null && item.node.attrs.checked !== null
      ? { checked: false }
      : undefined,
  )(state, dispatch);
};

const insertHardBreak: Command = (state, dispatch) => {
  dispatch?.(
    state.tr.replaceSelectionWith(nodes.hardBreak.create()).scrollIntoView(),
  );
  return true;
};

const addRowFromLastCell: Command = (state, dispatch, view) => {
  if (!isInTable(state) || view === undefined) return false;
  addRowAfter(state, dispatch);
  goToNextCell(1)(view.state, view.dispatch);
  return true;
};

const toggleChecklist =
  (nested: boolean): Command =>
  (state, dispatch) => {
    const { $from } = state.selection;
    for (let depth = $from.depth; depth > 0; depth--) {
      const item = $from.node(depth);
      if (item.type !== nodes.listItem) continue;
      if (item.attrs.checked === null) return false;
      const pos = $from.before(depth);
      const checked = !item.attrs.checked;
      if (dispatch) {
        const tr = state.tr.setNodeMarkup(pos, undefined, { checked });
        if (nested)
          item.descendants((node, offset) => {
            if (node.type === nodes.listItem && node.attrs.checked !== null)
              tr.setNodeMarkup(pos + 1 + offset, undefined, { checked });
          });
        dispatch(tr);
      }
      return true;
    }
    return false;
  };

const leaveCodeBlock: Command = (state, dispatch) => {
  const { $from } = state.selection;
  if ($from.parent.type !== nodes.codeBlock) return false;
  const pos = $from.after();
  const paragraph = nodes.paragraph.create();
  if (
    !$from
      .node(-1)
      .canReplaceWith(
        $from.indexAfter(-1),
        $from.indexAfter(-1),
        nodes.paragraph,
      )
  )
    return false;
  if (dispatch) {
    const tr = state.tr.insert(pos, paragraph);
    dispatch(
      tr.setSelection(Selection.near(tr.doc.resolve(pos + 1))).scrollIntoView(),
    );
  }
  return true;
};

export function isSelectionMarked(
  { doc, selection }: EditorState,
  mark: MarkType,
): boolean {
  let marked = true;
  doc.nodesBetween(selection.from, selection.to, (node) => {
    if (node.isText && !mark.isInSet(node.marks)) marked = false;
  });
  return marked;
}

export function toggleSelectionMark(
  state: EditorState,
  mark: MarkType,
  pressed: boolean,
): Transaction {
  const { from, to } = state.selection;
  return pressed
    ? state.tr.removeMark(from, to, mark)
    : state.tr.addMark(from, to, mark.create());
}

export function editingPlugins(
  onSubmit: Command | null,
  taskEnter = false,
): Plugin[] {
  return [
    markdownShortcuts,
    checklistShortcuts,
    startCodeFence,
    history(),
    keymap({
      ...(onSubmit !== null
        ? { "Mod-Enter": onSubmit }
        : taskEnter
          ? {
              "Mod-Enter": chainCommands(
                leaveCodeBlock,
                toggleChecklist(false),
              ),
              "Mod-Shift-Enter": toggleChecklist(true),
            }
          : { "Mod-Enter": () => true }),
      "Mod-z": (state, dispatch) =>
        (checklistShortcuts.getState(state) != null &&
          undoInputRule(state, dispatch)) ||
        undo(state, dispatch),
      "Shift-Mod-z": redo,
      "Mod-y": redo,
      Backspace: undoInputRule,
      "Mod-b": toggleMark(marks.strong),
      "Mod-i": toggleMark(marks.em),
      "Mod-Shift-x": toggleMark(marks.strike),
      "Mod-e": toggleMark(marks.code),
      "Mod-Shift-8": toBulletList,
      "Mod-Shift-9": toOrderedList,
      "Mod-Shift-7": toChecklist,
      "Mod-Shift-\\": toCodeBlock,
      "Shift-Enter": chainCommands(newlineInCode, insertHardBreak),
      Enter: splitItem,
      Tab: chainCommands(
        goToNextCell(1),
        addRowFromLastCell,
        sinkListItem(nodes.listItem),
      ),
      "Shift-Tab": chainCommands(
        goToNextCell(-1),
        liftListItem(nodes.listItem),
      ),
    }),
    keymap(baseKeymap),
    tableEditing(),
  ];
}
