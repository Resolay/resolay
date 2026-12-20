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
import { linkSelection, linkTransaction } from "./link-selection.ts";
import { linkDestination } from "./links.ts";
import { marks, nodes, schema } from "./schema.ts";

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
    type(text: string) {
      state = state.apply(state.tr.insertText(text));
    },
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
    expect(instance.markdown).toBe("text");
    if (action === "redo") instance.press("z", shifted);
  }
  expect(instance.markdown).toBe(expected);
});

test("Enter twice at the end of a quote places new text outside", () => {
  const instance = editor("> quote", 7);
  instance.press("Enter");
  expect(instance.state.selection.$from.parent.type).toBe(nodes.paragraph);
  expect(instance.state.selection.$from.parent.content.size).toBe(0);
  expect(instance.state.selection.$from.node(-1).type).toBe(nodes.blockquote);
  instance.press("Enter");
  expect(instance.state.selection.$from.node(-1).type).toBe(nodes.doc);
  instance.type("after");
  expect(instance.markdown).toBe("> quote\n\nafter");
});

test("three Enters leave a list then its quote", () => {
  const instance = editor("> - item", 8);
  instance.press("Enter");
  instance.press("Enter");
  expect(instance.state.selection.$from.node(-1).type).toBe(nodes.blockquote);
  instance.press("Enter");
  expect(instance.state.selection.$from.node(-1).type).toBe(nodes.doc);
  instance.type("after");
  expect(instance.markdown).toBe("> - item\n\nafter");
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
    let state = EditorState.create({
      doc: parseMarkdown(markdown),
      plugins: editingPlugins(() => {
        submissions++;
        return true;
      }),
    });
    state = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, position)),
    );
    const view = {
      get state() {
        return state;
      },
      dispatch(tr: Transaction) {
        state = state.apply(tr);
      },
    } as unknown as EditorView;
    const event = {
      key: "Enter",
      keyCode: 13,
      ctrlKey: true,
      preventDefault() {},
    } as KeyboardEvent;
    for (const plugin of state.plugins)
      if (plugin.props.handleKeyDown?.call(plugin, view, event)) break;
    expect(submissions).toBe(1);
    expect(serializeMarkdown(state.doc)).toBe(markdown);
  },
);

test("Ctrl+Shift+7 wraps only the paragraph inside a list item", () => {
  const instance = editor("- outer\n\n  paragraph\n\n- sibling", 12);
  instance.press("7", shifted);
  expect(instance.markdown).toContain("- [ ] paragraph");
  expect(instance.markdown).not.toContain("[ ] outer");
  expect(instance.markdown).not.toContain("[ ] sibling");
});

test("Ctrl+Enter exits code inside a checklist before toggling it", () => {
  const instance = editor("- [ ] item\n\n  ```\n  code\n  ```", 12);
  instance.press("Enter", mod);
  expect(instance.markdown).toContain("- [ ] item");
  expect(instance.state.selection.$from.parent.type).toBe(nodes.paragraph);
});

test.each([
  ["b", mod, "i", mod],
  ["b", mod, "x", shifted],
  ["b", mod, "e", mod],
  ["i", mod, "x", shifted],
  ["i", mod, "e", mod],
  ["x", shifted, "e", mod],
])(
  "mark shortcuts %s and %s round-trip",
  (first, firstOptions, second, secondOptions) => {
    const instance = editor("text", 1, 5);
    instance.press(first, firstOptions);
    instance.press(second, secondOptions);
    expect(parseMarkdown(instance.markdown).eq(instance.state.doc)).toBe(true);
  },
);

test.each([
  "<https://example.test>",
  "[https://example.test](https://other.test)",
])("removed link %s remains plain text after reload", (markdown) => {
  const doc = parseMarkdown(markdown);
  const state = EditorState.create({ doc });
  const plain = state.apply(
    state.tr.removeMark(1, doc.content.size - 1, schema.marks.link),
  );
  const loaded = parseMarkdown(serializeMarkdown(plain.doc));
  expect(loaded.eq(plain.doc)).toBe(true);
});

test.each([
  "https://example.test/a b",
  "https://example.test/a(b)",
  "https://example.test/a(b",
  "https://example.test/a<b>",
  "https://example.test/a\\b",
])(
  "link destination %s retains its label and destination after reload",
  (href) => {
    const state = EditorState.create({ doc: parseMarkdown("label") });
    const normalized = linkDestination(href, "");
    const linked = state.apply(
      state.tr.addMark(1, 6, marks.link.create({ href: normalized })),
    );
    const loaded = parseMarkdown(serializeMarkdown(linked.doc));
    expect(loaded.textContent).toBe("label");
    expect(loaded.firstChild?.firstChild?.marks[0]?.attrs.href).toBe(
      normalized,
    );
  },
);

test.each([
  ["b", mod],
  ["i", mod],
  ["x", shifted],
  ["e", mod],
])("link and %s marks round-trip", (key, options) => {
  const instance = editor("[text](https://example.test)", 1, 5);
  instance.press(key, options);
  expect(parseMarkdown(instance.markdown).eq(instance.state.doc)).toBe(true);
});

test("Ctrl+Enter in a plain nested item does not toggle its checklist parent", () => {
  const instance = editor("- [ ] parent\n  - child", 14);
  expect(() => instance.press("Enter", mod)).toThrow("Unhandled key Enter");
  expect(instance.markdown).toBe("- [ ] parent\n  - child");
});

test("a selection inside one link expands to that link and retains its attributes", () => {
  const doc = parseMarkdown('[task](/tasks/ENG-12 "Title") rest');
  const range = linkSelection(doc, 2, 4);
  expect(range?.from).toBe(1);
  expect(range?.to).toBe(5);
  expect(range?.existing?.attrs).toEqual({
    href: "/tasks/ENG-12",
    title: "Title",
  });
});

test("a selection spanning link and plain text does not expand or prefill", () => {
  const doc = parseMarkdown('[task](/tasks/ENG-12 "Title") rest');
  expect(linkSelection(doc, 2, 8)).toEqual({ from: 2, to: 8, existing: null });
});

test("a selection spanning a link and a mention keeps the entire selection", () => {
  const doc = parseMarkdown("[task](/tasks/ENG-12) @ada");
  const to = doc.content.size - 1;
  expect(linkSelection(doc, 1, to)).toEqual({ from: 1, to, existing: null });
});

test("applying a link range from a replaced document changes nothing", () => {
  const original = parseMarkdown("original text");
  const range = { doc: original, from: 1, to: 9 };
  const state = EditorState.create({ doc: parseMarkdown("replacement") });
  expect(
    linkTransaction(state, range, "https://example.test", null),
  ).toBeNull();
  expect(serializeMarkdown(state.doc)).toBe("replacement");
});
