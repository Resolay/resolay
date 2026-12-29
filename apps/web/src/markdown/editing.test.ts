import {
  AllSelection,
  EditorState,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import { CellSelection } from "prosemirror-tables";
import type { EditorView } from "prosemirror-view";
import { describe, expect, test, vi } from "vitest";
import {
  editingPlugins,
  isSelectionMarked,
  toggleSelectionMark,
} from "./editing.ts";
import { parseMarkdown, serializeMarkdown, textLinksAgain } from "./format.ts";
import {
  linkSelection,
  linkTransaction,
  supportsLinkSelection,
} from "./link-selection.ts";
import { linkDestination } from "./links.ts";
import { marks, nodes, schema } from "./schema.ts";
import { shortcuts } from "./shortcuts.ts";

function type(text: string, after = "", composing = false): string {
  const doc = parseMarkdown(after);
  let state = EditorState.create({
    doc,
    selection: TextSelection.atEnd(doc),
    plugins: editingPlugins(null),
  });
  for (const char of text) {
    const { from, to } = state.selection;
    const dispatched: Transaction[] = [];
    const view = {
      state,
      composing,
      dispatch: (tr: Transaction) => dispatched.push(tr),
    } as unknown as EditorView;
    const insert = () => state.tr.insertText(char, from, to);
    state.plugins.some((plugin) =>
      plugin.props.handleTextInput?.call(plugin, view, from, to, char, insert),
    );
    state = state.apply(dispatched[0] ?? insert());
  }
  return serializeMarkdown(state.doc);
}

describe("typing a Markdown shortcut", () => {
  test.each([
    ["担当は`@name`です", "担当は`@name`です"],
    ["cc`@name`", "cc`@name`"],
  ])("%j keeps the handle in code", (typed, markdown) => {
    expect(type(typed)).toBe(markdown);
  });

  test.each([
    ["\\`@ada", "` text", "`@ada` text"],
    ["\\`ask @ada or @bob-b now", "` text", "`ask @ada or @bob-b now` text"],
  ])(
    "a mention chosen in %j becomes text in code",
    (before, typed, markdown) => {
      expect(type(typed, before)).toBe(markdown);
    },
  );

  test("a backtick typed inside inline code stays in it", () => {
    expect(type("`", "``a `b``")).toBe("`` a `b` ``");
  });

  test("a checked marker in a paragraph saves as a checked item", () => {
    expect(type("[x] Ready")).toBe("- [x] Ready");
  });

  test("a checklist marker stays text while composing", () => {
    expect(type("[x] Ready", "", true)).toBe("\\[x\\] Ready");
  });

  test.each(shortcuts)("%j saves as %j", (typed, markdown) => {
    expect(type(typed)).toBe(markdown);
  });

  test.each([
    ["snake_case_name", "snake_case_name"],
    ["2*3*4", "2\\*3\\*4"],
    ["** not bold **", "\\*\\* not bold \\*\\*"],
    ["` not code `", "\\` not code \\`"],
    ["#Heading", "#Heading"],
    ["##### five", "\\##### five"],
  ])("%j stays text", (typed, markdown) => {
    expect(type(typed)).toBe(markdown);
  });
});

function editor(markdown: string, from: number, to = from, taskEnter = true) {
  let state = EditorState.create({
    doc: parseMarkdown(markdown),
    plugins: editingPlugins(null, taskEnter),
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
    dispatch(tr: Transaction) {
      state = state.apply(tr);
    },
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

test("a typed fence without a language starts an empty code block", () => {
  const target = editor("\\`\\`\\`", 4);
  target.press("Enter");
  expect(target.state.doc.firstChild?.type).toBe(nodes.codeBlock);
  expect(target.markdown).toBe("```\n\n```");
  expect(target.state.doc.eq(parseMarkdown(target.markdown))).toBe(true);
  target.press("z", { ctrlKey: true });
  expect(target.state.doc.firstChild?.textContent).toBe("```");
});

test.each([{ isComposing: true }, { keyCode: 229 }])(
  "an Enter used to confirm text does not start a fence with %j",
  (options) => {
    const target = editor("\\`\\`\\`sql", 7);
    target.press("Enter", options);
    expect(target.state.doc.firstChild?.type).toBe(nodes.paragraph);
    expect(target.state.doc.firstChild?.textContent).toBe("```sql");
  },
);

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

test("a partly bold selection counts as not bold, an unpressed Bold makes all of it bold, and a pressed Bold clears it", () => {
  const { state } = editor("**bold** plain", 1, 11);
  expect(isSelectionMarked(state, marks.strong)).toBe(false);
  const bold = state.apply(toggleSelectionMark(state, marks.strong, false));
  expect(serializeMarkdown(bold.doc)).toBe("**bold plain**");
  expect(isSelectionMarked(bold, marks.strong)).toBe(true);
  const cleared = bold.apply(toggleSelectionMark(bold, marks.strong, true));
  expect(serializeMarkdown(cleared.doc)).toBe("bold plain");
});

test.each([
  { selection: "moved to plain text", from: 6, to: 11, pressed: true },
  { selection: "moved to bold text", from: 1, to: 5, pressed: false },
  { selection: "collapsed in bold text", from: 3, to: 3, pressed: false },
  { selection: "collapsed in plain text", from: 8, to: 8, pressed: true },
])(
  "with the selection $selection, a Bold button whose pressed state is $pressed changes nothing",
  ({ from, to, pressed }) => {
    const { state } = editor("**bold** plain", from, to);
    const tr = toggleSelectionMark(state, marks.strong, pressed);
    expect(tr.docChanged).toBe(false);
    expect(serializeMarkdown(tr.doc)).toBe("**bold** plain");
  },
);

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
    plugins: editingPlugins(null, true),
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
])("URL text in %s links again", (markdown) => {
  const doc = parseMarkdown(markdown);
  expect(textLinksAgain(doc.textContent)).toBe(true);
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

test("a selection spanning link and plain text links exactly that selection without a prefill", () => {
  const doc = parseMarkdown('[task](/tasks/ENG-12 "Title") rest');
  const range = { from: 2, to: 8 };
  expect(linkSelection(doc, 2, 8)).toEqual({ ...range, existing: null });
  const state = EditorState.create({ doc });
  const tr = linkTransaction(state, { doc, ...range }, "/new", null);
  expect(tr && serializeMarkdown(tr.doc)).toBe(
    '[t](/tasks/ENG-12 "Title")[ask re](/new)st',
  );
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

test("a typed bare URL saves as an autolink", () => {
  expect(type("see https://example.test/path")).toBe(
    "see <https://example.test/path>",
  );
});

test("linking all text keeps a selection for bold and italic shortcuts", () => {
  const warning = vi.spyOn(console, "warn");
  const instance = editor("text", 1, 5);
  instance.dispatch(
    instance.state.tr.setSelection(new AllSelection(instance.state.doc)),
  );
  const state = instance.state;
  const tr = linkTransaction(
    state,
    { doc: state.doc, from: 0, to: state.doc.content.size },
    "https://example.test",
    null,
  );
  if (!tr) throw new Error("Missing transaction");
  instance.dispatch(tr);
  expect(instance.state.selection).toBeInstanceOf(AllSelection);
  expect(warning).not.toHaveBeenCalled();
  warning.mockRestore();
  instance.press("b", mod);
  instance.press("i", mod);
  expect(
    instance.state.doc.firstChild?.firstChild?.marks.map(
      (mark) => mark.type.name,
    ),
  ).toEqual(expect.arrayContaining(["link", "strong", "em"]));
});

test("linking text across a mention keeps the mention after reload", () => {
  const doc = parseMarkdown("Please ask @ada.");
  const state = EditorState.create({ doc });
  const tr = linkTransaction(
    state,
    { doc, from: 1, to: doc.content.size - 1 },
    "https://example.test",
    null,
  );
  if (!tr) throw new Error("Missing transaction");
  const loaded = parseMarkdown(serializeMarkdown(state.apply(tr).doc));
  const children = loaded.firstChild;
  expect(children?.child(1).type).toBe(nodes.mention);
  expect(
    children?.child(0).marks.some((mark) => mark.type === marks.link),
  ).toBe(true);
  expect(
    children?.child(2).marks.some((mark) => mark.type === marks.link),
  ).toBe(true);
});

test("checklist and code block Enter shortcuts require explicit opt-in", () => {
  const checklist = editor("- [ ] item", 4, 4, false);
  checklist.press("Enter", mod);
  expect(checklist.markdown).toBe("- [ ] item");
  const code = editor("```\ncode\n```", 2, 2, false);
  code.press("Enter", mod);
  expect(code.markdown).toBe("```\ncode\n```");
});

test("table cell selections cannot open formatting or link controls", () => {
  const doc = parseMarkdown("| one | two |\n| --- | --- |\n| a | b |");
  const cells: number[] = [];
  doc.descendants((node, pos) => {
    if (node.type === nodes.tableCell || node.type === nodes.tableHeader)
      cells.push(pos);
  });
  const [first, second] = cells;
  if (first === undefined || second === undefined)
    throw new Error("Missing cells");
  const selection = CellSelection.create(doc, first, second);
  expect(supportsLinkSelection(selection)).toBe(false);
});

test("a typed URL with an entity-shaped query keeps the query", () => {
  const href = "https://example.test/?a=1&copy;=2";
  const loaded = parseMarkdown(type(href));
  expect(loaded.firstChild?.firstChild?.marks[0]?.attrs.href).toBe(href);
});

test("a typed unsupported URL remains text", () => {
  const text = "ftp://example.test/path";
  const loaded = parseMarkdown(type(text));
  expect(loaded.textContent).toBe(text);
  expect(
    loaded.firstChild?.firstChild?.marks.some(
      (mark) => mark.type === marks.link,
    ),
  ).toBe(false);
});

test("linking before a plain at-sign keeps it plain after reload", () => {
  const instance = editor("person@ada.example", 1, 7);
  const state = instance.state;
  const tr = linkTransaction(
    state,
    { doc: state.doc, from: 1, to: 7 },
    "/person",
    null,
  );
  if (!tr) throw new Error("Missing transaction");
  const saved = serializeMarkdown(state.apply(tr).doc);
  const loaded = parseMarkdown(saved);
  expect(loaded.textContent).toBe("person@ada.example");
  expect(loaded.firstChild?.childCount).toBe(2);
  expect(loaded.firstChild?.child(1).type).toBe(schema.nodes.text);
});

test("plain mentions keep their at-sign in Markdown", () => {
  const saved = type("ask @ada");
  expect(saved).toBe("ask @ada");
  const loaded = parseMarkdown(saved);
  expect(loaded.firstChild?.child(0).text).toBe("ask ");
  expect(loaded.firstChild?.child(1).type).toBe(nodes.mention);
  expect(loaded.firstChild?.child(1).attrs.handle).toBe("ada");
});

test("email addresses keep their at-sign in Markdown", () => {
  expect(type("mail person@example.test")).toBe("mail person@example.test");
});

test("protocol-relative text reloads without angle brackets", () => {
  const text = "//example.test/path";
  const saved = type(text);
  expect(saved).not.toContain("<");
  expect(parseMarkdown(saved).textContent).toBe(text);
});

test("code shortcut preserves enclosing spaces after reload", () => {
  const instance = editor("a red car", 2, 7);
  instance.press("e", mod);
  expect(parseMarkdown(instance.markdown).textContent).toBe("a red car");
  const state = EditorState.create({ doc: parseMarkdown("a red car") });
  const marked = state.apply(state.tr.addMark(2, 7, marks.code.create()));
  expect(parseMarkdown(serializeMarkdown(marked.doc)).textContent).toBe(
    "a red car",
  );
  const backticks = EditorState.create({ doc: parseMarkdown("a red car") });
  const withBacktick = backticks.apply(backticks.tr.insertText("`", 4));
  const markedBacktick = withBacktick.apply(
    withBacktick.tr.addMark(2, 8, marks.code.create()),
  );
  expect(parseMarkdown(serializeMarkdown(markedBacktick.doc)).textContent).toBe(
    "a r`ed car",
  );
});

test("link selection across paragraphs does not expand either link", () => {
  const doc = parseMarkdown("[one](/same)\n\n[two](/same)");
  const range = linkSelection(doc, 2, 8);
  expect(range).toEqual({ from: 2, to: 8, existing: null });
  if (!range) throw new Error("Missing range");
  const state = EditorState.create({ doc });
  const tr = linkTransaction(state, { doc, ...range }, "/new", null);
  if (!tr) throw new Error("Missing transaction");
  const loaded = parseMarkdown(serializeMarkdown(state.apply(tr).doc));
  expect(loaded.child(0).child(0).marks[0]?.attrs.href).toBe("/same");
  expect(loaded.child(1).lastChild?.marks[0]?.attrs.href).toBe("/same");
});

test.each(["/old", "/new"])(
  "editing an image link to %s keeps the image linked",
  (href) => {
    const doc = parseMarkdown('[Open ![details](/file)](/old "Guide")');
    const range = linkSelection(doc, 1, doc.content.size - 1);
    if (!range) throw new Error("Missing range");
    const state = EditorState.create({ doc });
    const tr = linkTransaction(
      state,
      { doc, ...range },
      href,
      range.existing?.attrs.title,
    );
    if (!tr) throw new Error("Missing transaction");
    const loaded = parseMarkdown(serializeMarkdown(state.apply(tr).doc));
    const image = loaded.firstChild?.lastChild;
    expect(image?.type).toBe(nodes.image);
    expect(
      image?.marks.find((mark) => mark.type === marks.link)?.attrs,
    ).toMatchObject({ href, title: "Guide" });
  },
);

test.each([
  ["person@example.test", true],
  ["https://example.test", true],
  ["See https://example.test for details", false],
])("only an entire address is locked: %s", (label, locked) => {
  expect(textLinksAgain(label)).toBe(locked);
});

test.each([
  ["https://example.test/a\tb", "https://example.test/a%09b"],
  [
    "https://example.test/a b(<c>\\d)",
    "https://example.test/a%20b%28%3Cc%3E%5Cd%29",
  ],
])(
  "the destination %j is encoded as %s and survives reload",
  (typed, encoded) => {
    const href = linkDestination(typed, "");
    expect(href).toBe(encoded);
    const state = editor("label", 1, 6).state;
    const tr = linkTransaction(
      state,
      { doc: state.doc, from: 1, to: 6 },
      href,
      null,
    );
    if (!tr) throw new Error("Missing transaction");
    expect(
      parseMarkdown(serializeMarkdown(state.apply(tr).doc)).firstChild
        ?.firstChild?.marks[0]?.attrs.href,
    ).toBe(href);
  },
);

test("an entity-shaped ampersand in a title survives changing the URL", () => {
  const doc = parseMarkdown(
    '[label](https://example.test "literal &amp;copy;")',
  );
  const state = EditorState.create({ doc });
  const tr = linkTransaction(
    state,
    { doc, from: 1, to: 6 },
    "https://other.test",
    doc.firstChild?.firstChild?.marks[0]?.attrs.title,
  );
  if (!tr) throw new Error("Missing transaction");
  expect(
    parseMarkdown(serializeMarkdown(state.apply(tr).doc)).firstChild?.firstChild
      ?.marks[0]?.attrs.title,
  ).toBe("literal &copy;");
});
