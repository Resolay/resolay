import { Slice } from "prosemirror-model";
import type { EditorState, Transaction } from "prosemirror-state";
import { parseMarkdown } from "./format.ts";
import { pastedTaskIdentifier, safeHref } from "./links.ts";
import { marks, nodes } from "./schema.ts";
import { taskLinkText } from "./suggest.ts";

export type PasteContext = { origin: string; projectKeys: readonly string[] };

export function pasteText(
  state: EditorState,
  text: string,
  { origin, projectKeys }: PasteContext,
): Transaction | null {
  const { selection } = state;
  if (selection.$from.parent.type.spec.code) return null;
  const identifier = pastedTaskIdentifier(text, origin, projectKeys);
  if (identifier !== null) {
    return state.tr
      .replaceSelection(new Slice(taskLinkText(identifier, origin), 0, 0))
      .scrollIntoView();
  }
  const url = text.trim();
  if (!selection.empty && /^https?:\/\/\S+$/.test(url) && safeHref(url)) {
    return state.tr.addMark(
      selection.from,
      selection.to,
      marks.link.create({ href: url }),
    );
  }
  const pasted = parseMarkdown(text);
  const open =
    pasted.childCount === 1 && pasted.firstChild?.type === nodes.paragraph
      ? 1
      : 0;
  return state.tr
    .replaceSelection(new Slice(pasted.content, open, open))
    .scrollIntoView();
}
