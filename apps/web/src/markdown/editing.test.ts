import { EditorState, type Transaction } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { describe, expect, test } from "vitest";
import { markdownShortcuts } from "./editing.ts";
import { serializeMarkdown } from "./format.ts";
import { schema } from "./schema.ts";

function type(text: string): string {
  let state = EditorState.create({ schema, plugins: [markdownShortcuts] });
  for (const char of text) {
    const { from, to } = state.selection;
    const dispatched: Transaction[] = [];
    const view = {
      state,
      composing: false,
      dispatch: (tr: Transaction) => dispatched.push(tr),
    } as unknown as EditorView;
    const insert = () => state.tr.insertText(char, from, to);
    markdownShortcuts.props.handleTextInput?.call(
      markdownShortcuts,
      view,
      from,
      to,
      char,
      insert,
    );
    state = state.apply(dispatched[0] ?? insert());
  }
  return serializeMarkdown(state.doc);
}

describe("typing a Markdown shortcut", () => {
  test.each([
    ["**bold** text", "**bold** text"],
    ["*italic* text", "*italic* text"],
    ["_italic_ text", "*italic* text"],
    ["~struck~ text", "~~struck~~ text"],
    ["# Heading", "# Heading"],
    ["## Heading", "## Heading"],
    ["### Heading", "### Heading"],
    ["#### Heading", "#### Heading"],
    ["* item", "* item"],
    ["- item", "- item"],
    ["+ item", "+ item"],
    ["1. item", "1. item"],
    ["[] task", "- [ ] task"],
    ["> quote", "> quote"],
    ["___", "---"],
    ["|--Name", "| Name |  |  |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |"],
  ])("%j saves as %j", (typed, markdown) => {
    expect(type(typed)).toBe(markdown);
  });

  test.each([
    ["snake_case_name", "snake_case_name"],
    ["2*3*4", "2\\*3\\*4"],
    ["** not bold **", "\\*\\* not bold \\*\\*"],
    ["#Heading", "#Heading"],
    ["##### five", "\\##### five"],
  ])("%j stays text", (typed, markdown) => {
    expect(type(typed)).toBe(markdown);
  });
});
