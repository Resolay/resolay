import {
  AllSelection,
  EditorState,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { describe, expect, test } from "vitest";
import { editingPlugins, markdownShortcuts } from "./editing.ts";
import { parseMarkdown, serializeMarkdown } from "./format.ts";
import { nodes, schema } from "./schema.ts";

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

function editor(markdown: string, from: number, to = from) {
  let state = EditorState.create({
    doc: parseMarkdown(markdown),
    plugins: editingPlugins(null),
  });
  state = state.apply(
    state.tr.setSelection(TextSelection.create(state.doc, from, to)),
  );
  const view = {
    get state() {
      return state;
    },
    dispatch(tr: Transaction) {
      state = state.apply(tr);
    },
  } as unknown as EditorView;
  const press = (key: string, options: KeyboardEventInit = {}) => {
    const event = {
      key,
      keyCode:
        key.length === 1
          ? key.toUpperCase().charCodeAt(0)
          : ({ Enter: 13 } as Record<string, number>)[key],
      preventDefault() {},
      ...options,
    } as KeyboardEvent;
    for (const plugin of state.plugins) {
      if (plugin.props.handleKeyDown?.call(plugin, view, event)) return;
    }
    throw new Error(`Unhandled key ${key}`);
  };
  return {
    press,
    get markdown() {
      return serializeMarkdown(state.doc);
    },
    get state() {
      return state;
    },
  };
}

const mod = { ctrlKey: true };
const shifted = { ctrlKey: true, shiftKey: true };
test.each([
  ["Ctrl+B", "text", "**text**", "b", mod],
  ["Ctrl+I", "text", "*text*", "i", mod],
  ["Ctrl+Shift+X", "text", "~~text~~", "x", shifted],
  ["Ctrl+E", "text", "`text`", "e", mod],
  ["Ctrl+Shift+8", "text", "- text", "8", shifted],
  ["Ctrl+Shift+9", "text", "1. text", "9", shifted],
  ["Ctrl+Shift+7", "text", "- [ ] text", "7", shifted],
  ["Ctrl+Shift+\\", "text", "```\ntext\n```", "\\", shifted],
])("pressing %s on %j saves as %j", (_name, input, expected, key, options) => {
  const instance = editor(input, 1, 5);
  instance.press(key, options);
  expect(instance.markdown).toBe(expected);
});

test.each([
  ["Shift+Enter", "text", "te\\\nxt", "break"],
  ["Ctrl+Z", "text", "text", "undo"],
  ["Ctrl+Shift+Z", "text", "**text**", "redo"],
])("pressing %s on %j saves as %j", (_name, input, expected, action) => {
  const instance = action === "break" ? editor(input, 3) : editor(input, 1, 5);
  if (action === "break") {
    instance.press("Enter", { shiftKey: true });
  } else {
    instance.press("b", mod);
    instance.press("z", mod);
    if (action === "redo") instance.press("z", shifted);
  }
  expect(instance.markdown).toBe(expected);
});

test("pressing Enter on an empty last quote paragraph leaves the quote", () => {
  const instance = editor("> quote\n>\n> ", 9);
  instance.press("Enter");
  expect(instance.state.doc.lastChild?.type).toBe(nodes.paragraph);
});

test("pressing Ctrl+Enter toggles a checklist item and Shift includes nested items", () => {
  const instance = editor("- [ ] parent\n  - [ ] child", 4);
  instance.press("Enter", shifted);
  expect(instance.markdown).toBe("- [x] parent\n  - [x] child");
  instance.press("Enter", mod);
  expect(instance.markdown).toBe("- [ ] parent\n  - [x] child");
});

test("pressing Ctrl+Enter in a code block adds a paragraph after it", () => {
  const instance = editor("```\ncode\n```", 2);
  instance.press("Enter", mod);
  expect(instance.state.doc.lastChild?.type).toBe(nodes.paragraph);
  expect(instance.state.selection.$from.parent.type).toBe(nodes.paragraph);
});

test("pressing Ctrl+Shift+7 on a whole-document selection saves a checklist", () => {
  let state = EditorState.create({
    doc: parseMarkdown("text"),
    plugins: editingPlugins(null),
  });
  state = state.apply(state.tr.setSelection(new AllSelection(state.doc)));
  const view = {
    get state() {
      return state;
    },
    dispatch(tr: Transaction) {
      state = state.apply(tr);
    },
  } as unknown as EditorView;
  const event = {
    key: "7",
    keyCode: 55,
    ctrlKey: true,
    shiftKey: true,
    preventDefault() {},
  } as KeyboardEvent;
  for (const plugin of state.plugins)
    if (plugin.props.handleKeyDown?.call(plugin, view, event)) break;
  expect(serializeMarkdown(state.doc)).toBe("- [ ] text");
});

test("pressing Enter in a list inside a quote splits the list item", () => {
  const instance = editor("> - item", 8);
  instance.press("Enter");
  const quote = instance.state.doc.firstChild;
  expect(quote?.type).toBe(nodes.blockquote);
  expect(quote?.firstChild?.type).toBe(nodes.bulletList);
  expect(quote?.firstChild?.childCount).toBe(2);
});

test.each([
  ["- [ ] item", 4],
  ["```\ncode\n```", 2],
])(
  "pressing Ctrl+Enter submits from %j when the editor has a submit action",
  (markdown, position) => {
    let submissions = 0;
    const state = EditorState.create({
      doc: parseMarkdown(markdown),
      plugins: editingPlugins(() => {
        submissions++;
        return true;
      }),
    });
    const selected = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, position)),
    );
    const view = { state: selected, dispatch() {} } as unknown as EditorView;
    const event = {
      key: "Enter",
      keyCode: 13,
      ctrlKey: true,
      preventDefault() {},
    } as KeyboardEvent;
    for (const plugin of selected.plugins)
      if (plugin.props.handleKeyDown?.call(plugin, view, event)) break;
    expect(submissions).toBe(1);
    expect(serializeMarkdown(selected.doc)).toBe(markdown);
  },
);
