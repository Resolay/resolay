import type { Mark, Node } from "prosemirror-model";
import {
  AllSelection,
  type EditorState,
  type Selection,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import { CellSelection } from "prosemirror-tables";
import { marks, nodes } from "./schema.ts";

export function supportsLinkSelection(selection: Selection): boolean {
  return !selection.empty && !(selection instanceof CellSelection);
}

export function linkSelection(
  doc: Node,
  selectionFrom: number,
  selectionTo: number,
): { from: number; to: number; existing: Mark | null } | null {
  let from = selectionTo;
  let to = selectionFrom;
  doc.nodesBetween(selectionFrom, selectionTo, (node, pos) => {
    if (!node.isText) return;
    from = Math.min(from, Math.max(pos, selectionFrom));
    to = Math.max(to, Math.min(pos + node.nodeSize, selectionTo));
  });
  if (from >= to) return null;
  const $start = doc.resolve(from);
  const existing =
    marks.link.isInSet($start.marks()) ??
    marks.link.isInSet($start.nodeAfter?.marks ?? []);
  let wholeLink = existing != null && $start.sameParent(doc.resolve(to));
  doc.nodesBetween(selectionFrom, selectionTo, (node) => {
    if (node.isInline && !existing?.isInSet(node.marks)) wholeLink = false;
  });
  if (existing && wholeLink) {
    const $from = $start;
    let index = $from.index();
    let start = $from.pos - $from.textOffset;
    while (index > 0 && existing.isInSet($from.parent.child(index - 1).marks)) {
      index--;
      start -= $from.parent.child(index).nodeSize;
    }
    let end = start;
    while (
      index < $from.parent.childCount &&
      existing.isInSet($from.parent.child(index).marks)
    ) {
      end += $from.parent.child(index).nodeSize;
      index++;
    }
    from = Math.min(from, start);
    to = Math.max(to, end);
  }
  return wholeLink
    ? { from, to, existing: existing ?? null }
    : { from: selectionFrom, to: selectionTo, existing: null };
}

export function linkTransaction(
  state: EditorState,
  range: { doc: Node; from: number; to: number },
  href: string,
  title: string | null,
): Transaction | null {
  if (state.doc !== range.doc) return null;
  const tr = state.tr.removeMark(range.from, range.to, marks.link);
  if (href !== "") {
    state.doc.nodesBetween(range.from, range.to, (node, pos) => {
      if (
        node.isInline &&
        node.type !== nodes.mention &&
        state.doc.resolve(pos).parent.type.allowsMarkType(marks.link)
      )
        tr.addMark(
          Math.max(pos, range.from),
          Math.min(pos + node.nodeSize, range.to),
          marks.link.create({ href, title }),
        );
    });
  }
  return tr.setSelection(
    state.selection instanceof AllSelection
      ? new AllSelection(tr.doc)
      : TextSelection.between(
          tr.doc.resolve(range.from),
          tr.doc.resolve(range.to),
        ),
  );
}
