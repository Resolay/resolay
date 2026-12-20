import type { Mark, Node } from "prosemirror-model";
import {
  type EditorState,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import { marks } from "./schema.ts";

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
  let wholeLink = existing != null;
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
  let tr = state.tr.removeMark(range.from, range.to, marks.link);
  if (href !== "")
    tr = tr.addMark(range.from, range.to, marks.link.create({ href, title }));
  return tr.setSelection(TextSelection.create(tr.doc, range.from, range.to));
}
