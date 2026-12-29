import { EditorState } from "prosemirror-state";
import { parseMarkdown, serializeMarkdown } from "../src/markdown/format.ts";
import { pasteText } from "../src/markdown/paste.ts";

export function roundTrip(text: string, html: string) {
  const state = EditorState.create({ doc: parseMarkdown("") });
  const tr = pasteText(
    state,
    text,
    { origin: "https://example.test", projectKeys: [] },
    html,
  );
  const doc = tr?.doc ?? state.doc;
  const markdown = serializeMarkdown(doc);
  return { markdown, equal: doc.eq(parseMarkdown(markdown)) };
}
