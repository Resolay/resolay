import { toggleMark } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import type { Node } from "prosemirror-model";
import { type Command, EditorState, TextSelection } from "prosemirror-state";
import { describe, expect, test } from "vitest";
import { corpus } from "./corpus/index.ts";
import { excerptOf, parseMarkdown, serializeMarkdown } from "./format.ts";
import { marks, nodes, schema } from "./schema.ts";

const paragraph = (...content: Node[]) =>
  nodes.doc.create(null, nodes.paragraph.create(null, content));

describe("typed text that looks like Markdown syntax", () => {
  test.each([
    ["an entity", paragraph(schema.text("&amp; and &#169;"))],
    ["an autolink", paragraph(schema.text("write to <a@example.test>"))],
    [
      "a checkbox in a plain list item",
      nodes.doc.create(
        null,
        nodes.bulletList.create(
          null,
          nodes.listItem.create(
            null,
            nodes.paragraph.create(null, schema.text("[x] done")),
          ),
        ),
      ),
    ],
    [
      "a handle character after a mention",
      paragraph(nodes.mention.create({ handle: "bob" }), schema.text("_x")),
    ],
  ])("stays text through one save and load: %s", (_, doc) => {
    expect(parseMarkdown(serializeMarkdown(doc)).toJSON()).toEqual(
      doc.toJSON(),
    );
  });
});

const loadAndSave = (markdown: string) =>
  serializeMarkdown(parseMarkdown(markdown));

test.each([
  ["<https://example.test/a_b_c>", "<https://example.test/a_b_c>"],
  [
    "see https://example.test/a_b_c now",
    "see <https://example.test/a_b_c> now",
  ],
  [
    "[https://example.test/x_y](https://example.test/x_y)",
    "<https://example.test/x_y>",
  ],
])("%s", (markdown, expected) => {
  expect(loadAndSave(markdown)).toBe(expected);
});

describe("every corpus file", () => {
  test.each(corpus)(
    "%s reaches a fixed point after one load and save",
    (_, source) => {
      const saved = loadAndSave(source);
      expect(loadAndSave(saved)).toBe(saved);
    },
  );

  test.each(corpus)(
    "%s keeps its document through one load and save",
    (_, source) => {
      const loaded = parseMarkdown(source);
      expect(parseMarkdown(serializeMarkdown(loaded)).toJSON()).toEqual(
        loaded.toJSON(),
      );
    },
  );
});

test.each([
  ["https://example.test/?a=1&copy;=2", "end\\"],
  ["/a(b)?q=one&foo;", 'a "quote" and \\ slash'],
  ["https://example.test/path%20with%20spaces", "parentheses (and) spaces"],
  ["/a b", null],
  ["https://example.test/a <b> (c) \\d &copy; ü", "title"],
  ["/x", ""],
  ["/a b", ""],
  ["/a b\nc", null],
  ["/a b\rc", null],
  ["/a\nb", "title"],
  ["/a\tb", null],
  ["", null],
  ["", ""],
  ["", "title"],
])("link and image destination %j and title %j round-trip", (href, title) => {
  const doc = paragraph(
    schema.text("label", [marks.link.create({ href, title })]),
    nodes.image.create({ src: href, title, alt: "photo" }),
  );
  expect(parseMarkdown(serializeMarkdown(doc)).toJSON()).toEqual(doc.toJSON());
});

test.each(["https://example.test/a b", "https://example.test/<a> b"])(
  "a link labeled with its own address %j round-trips",
  (href) => {
    const doc = paragraph(schema.text(href, [marks.link.create({ href })]));
    expect(parseMarkdown(serializeMarkdown(doc)).toJSON()).toEqual(
      doc.toJSON(),
    );
  },
);

test.each([
  ["[label](</a b>)", "[label](</a b>)"],
  ["[label](/a%20b)", "[label](/a%20b)"],
  ['[label](/x "")', '[label](/x "")'],
  ["[label](/x '')", '[label](/x "")'],
  ["[label](/x ())", '[label](/x "")'],
  ["[label](/x)", "[label](/x)"],
  ["[label]()", "[label]()"],
  ['[label](<> "")', '[label](<> "")'],
  ['![photo](<> "")', '![photo](<> "")'],
  ["[label](</a b&#10;c>)", "[label](</a b&#10;c>)"],
  ["![photo](</a b&#13;c>)", "![photo](</a b&#13;c>)"],
  ['![photo](</a b> "")', '![photo](</a b> "")'],
  [
    '[https://example.test/x](https://example.test/x "")',
    '[https://example.test/x](https://example.test/x "")',
  ],
])("%s saves as %s", (markdown, expected) => {
  expect(loadAndSave(markdown)).toBe(expected);
});

test.each([
  "java&#9;script:alert(1)",
  "java&#10;script:alert(1)",
  "java&#13;script:alert(1)",
  "&#10; javascript:alert(1)",
  "javascript:alert(1) //",
  "data:text/html, x",
])("the unsafe destination %s makes no link or image", (destination) => {
  const loaded = parseMarkdown(
    `[label](<${destination}>) ![photo](<${destination}>)`,
  );
  loaded.descendants((node) => {
    expect(node.marks).toEqual([]);
    expect(node.type).not.toBe(nodes.image);
  });
});

test("an autolink with an entity-shaped query round-trips", () => {
  const href = "https://example.test/?a=1&copy;=2";
  const doc = paragraph(schema.text(href, [marks.link.create({ href })]));
  expect(parseMarkdown(serializeMarkdown(doc)).toJSON()).toEqual(doc.toJSON());
});

const serverMentionPattern = /(?<![\w@.-])@([a-z0-9][a-z0-9_-]{0,38})/gi;

const mentionsOf = (doc: Node) => {
  const handles: string[] = [];
  doc.descendants((node) => {
    if (node.type === nodes.mention) handles.push(node.attrs.handle);
  });
  return handles;
};

test.each([
  ["@ada_x", "@ada_x", ["ada_x"]],
  ["@ada_", "@ada_", ["ada_"]],
  ["@ada_-x, look", "@ada_-x, look", ["ada_-x"]],
  ["@ada-_x and @bob_", "@ada-_x and @bob_", ["ada-_x", "bob_"]],
  ["@ada-__x and @bob__", "@ada-__x and @bob__", ["ada-__x", "bob__"]],
  ["_see @ada_ now_", "\\_see @ada_ now\\_", ["ada_"]],
  ["__init and @ada_", "\\_\\_init and @ada_", ["ada_"]],
  ["@ada_@bob_", "@ada_@bob\\_", ["ada_"]],
  ["a@ada_ and _b_", "a@ada\\_ and \\_b\\_", []],
  [
    "https://example.test/@ada_ @bob_",
    "<https://example.test/@ada_> @bob_",
    ["bob_"],
  ],
])("typed text %s saves as %s", (text, saved, handles) => {
  const source = paragraph(schema.text(text));
  expect(serializeMarkdown(source)).toBe(saved);
  const loaded = parseMarkdown(saved);
  expect(mentionsOf(loaded)).toEqual(handles);
  expect(
    loaded.textBetween(0, loaded.content.size, "", (node) =>
      node.type === nodes.mention ? `@${node.attrs.handle}` : "",
    ),
  ).toBe(text);
  expect(serializeMarkdown(loaded)).toBe(saved);
});

test("a link label keeps the underscore of a handle", () => {
  const source = paragraph(
    schema.text("@ada_ _x_", [marks.link.create({ href: "/x" })]),
  );
  const saved = serializeMarkdown(source);
  expect(saved).toBe("[@ada_ \\_x\\_](/x)");
  expect(parseMarkdown(saved).toJSON()).toEqual(source.toJSON());
});

test("an underscore after a hyphen still opens emphasis outside a mention", () => {
  expect(loadAndSave("a-_b_")).toBe("a-*b*");
});

const linkedLabel = (text: string) =>
  schema.text(text, [marks.link.create({ href: "/x" })]);

const linkedImage = nodes.image.create({ src: "/photo", alt: "person" }, null, [
  marks.link.create({ href: "/x" }),
]);

const linkedMention = nodes.mention.create({ handle: "bob" }, null, [
  marks.link.create({ href: "/x" }),
]);

const expectedAfterLink = (
  label: string,
  following: Node,
  mention: Node | null = null,
) =>
  paragraph(
    linkedLabel(label),
    ...(mention ? [mention, following] : [following]),
  );

test.each([
  {
    name: "a link ending in a mention boundary keeps the following mention",
    label: "Ask ",
    following: "@ada for review",
    saved: "[Ask ](/x)@ada for review",
    expected: expectedAfterLink(
      "Ask ",
      schema.text(" for review"),
      nodes.mention.create({ handle: "ada" }),
    ),
    serverMentions: ["ada"],
  },
  {
    name: "a link ending in a word character escapes every leading at-sign",
    label: "foo",
    following: "@@ada",
    saved: "[foo](/x)&#64;&#64;ada",
    expected: expectedAfterLink("foo", schema.text("@@ada")),
    serverMentions: [],
  },
  {
    name: "a link ending in a word character keeps an email-shaped suffix plain",
    label: "person",
    following: "@ada.example",
    saved: "[person](/x)&#64;ada.example",
    expected: expectedAfterLink("person", schema.text("@ada.example")),
    serverMentions: [],
  },
])("$name", ({ label, following, saved, expected, serverMentions }) => {
  const source = paragraph(linkedLabel(label), schema.text(following));
  expect(serializeMarkdown(source)).toBe(saved);
  expect(parseMarkdown(saved).toJSON()).toEqual(expected.toJSON());
  expect(
    [...saved.matchAll(serverMentionPattern)].map(([, handle]) => handle),
  ).toEqual(serverMentions);
});

test.each([
  {
    name: "a linked image keeps an email-shaped suffix plain",
    source: paragraph(linkedImage, schema.text("@ada.example")),
    saved: "[![person](/photo)](/x)&#64;ada.example",
    expected: paragraph(linkedImage, schema.text("@ada.example")),
  },
  {
    name: "a linked mention keeps a following mention plain",
    source: paragraph(linkedMention, schema.text("@ada")),
    saved: "[@bob](/x)&#64;ada",
    expected: paragraph(linkedLabel("@bob"), schema.text("@ada")),
  },
])("$name", ({ source, saved, expected }) => {
  expect(serializeMarkdown(source)).toBe(saved);
  const loaded = parseMarkdown(saved);
  expect(loaded.toJSON()).toEqual(expected.toJSON());
  expect(mentionsOf(loaded)).toEqual([]);
  expect(
    [...saved.matchAll(serverMentionPattern)].map(([, handle]) => handle),
  ).not.toContain("ada");
});

test.each([
  [[linkedLabel("foo")], "[foo](/x)\\\n@ada"],
  [[], "\\\n@ada"],
])("a mention after a linked hard break stays a mention", (before, saved) => {
  const linkedBreak = nodes.hardBreak.create(null, null, [
    marks.link.create({ href: "/x" }),
  ]);
  const source = paragraph(...before, linkedBreak, schema.text("@ada"));
  expect(serializeMarkdown(source)).toBe(saved);
  expect(parseMarkdown(saved).toJSON()).toEqual(
    paragraph(
      ...before,
      nodes.hardBreak.create(),
      nodes.mention.create({ handle: "ada" }),
    ).toJSON(),
  );
  expect(
    [...saved.matchAll(serverMentionPattern)].map(([, handle]) => handle),
  ).toEqual(["ada"]);
});

const serverMentions = (markdown: string) =>
  [...markdown.matchAll(serverMentionPattern)].map(([, handle]) => handle);

test.each([
  ["[@ada\\_](/x)", ["ada"]],
  ["[@ada\\_x and @bob_](/x)", ["ada", "bob_"]],
  ["*[see @ada-\\_x](/x)*", ["ada-"]],
  ["[@ada_](/x)", ["ada_"]],
  ["\\@ada\\_x", ["ada"]],
  ["@ada\\_x", ["ada"]],
  [
    "[https://example.test/@ada\\_](https://example.test/@ada_)",
    ["ada", "ada_"],
  ],
])("editing around %s keeps who it mentions", (markdown, handles) => {
  expect(serverMentions(markdown)).toEqual(handles);
  const state = EditorState.create({
    doc: parseMarkdown(`before\n\n${markdown}`),
  });
  const edited = state.apply(
    state.tr
      .insertText(" after", state.doc.content.size - 1)
      .insertText("changed ", 1)
      .addMark(1, state.doc.content.size + 13, marks.strong.create()),
  );
  const saved = serializeMarkdown(edited.doc);
  expect(saved).toContain("changed before");
  expect(saved).toContain("after");
  expect(serverMentions(saved)).toEqual(handles);
  expect(loadAndSave(saved)).toBe(saved);
});

test("inline code over an escaped handle stays one code span", () => {
  const state = EditorState.create({ doc: parseMarkdown("[@ada\\_](/x)") });
  const { doc } = state.apply(state.tr.addMark(1, 6, marks.code.create()));
  expect(serializeMarkdown(doc)).toBe("[`@ada_`](/x)");
});

test.each([
  ["a whole link label", "[@ada\\_](/x)", 1, 6, "[`@ada_`](/x)"],
  ["the underscore alone", "[@ada\\_](/x)", 5, 6, "[@ada`_`](/x)"],
  ["the end of a label", "[@ada\\_x](/x)", 3, 7, "[@a`da_x`](/x)"],
  ["a label before the underscore", "[@ada\\_](/x)", 1, 5, "[`@ada`\\_](/x)"],
  ["a label with a backtick", "[@ada\\_\\`x](/x)", 1, 8, "[`` @ada_`x ``](/x)"],
  ["text outside a link", "\\@ada\\_x", 1, 7, "`@ada_x`"],
  ["text after a mention", "@ada\\_x", 2, 4, "@ada`_x`"],
  ["a label in a list", "- [@ada\\_](/x)", 3, 8, "- [`@ada_`](/x)"],
  [
    "a label in a table",
    "| [@ada\\_](/x) |\n| --- |",
    3,
    8,
    "| [`@ada_`](/x) |\n| --- |",
  ],
])(
  "inline code turned on and off over %s keeps the escaped underscore",
  (_name, markdown, from, to, coded) => {
    const doc = parseMarkdown(markdown);
    const original = serializeMarkdown(doc);
    let state = EditorState.create({
      doc,
      selection: TextSelection.create(doc, from, to),
      plugins: [history({ newGroupDelay: 0 })],
    });
    const saveAfter = (command: Command) => {
      command(state, (tr) => {
        state = state.apply(tr);
      });
      return serializeMarkdown(state.doc);
    };
    const toggleCode = toggleMark(marks.code);
    expect(saveAfter(toggleCode)).toBe(coded);
    expect(saveAfter(undo)).toBe(original);
    expect(saveAfter(redo)).toBe(coded);
    expect(saveAfter(toggleCode)).toBe(original);
    expect(serverMentions(original)).toEqual(serverMentions(markdown));
    expect(saveAfter(undo)).toBe(coded);
    expect(saveAfter(redo)).toBe(original);
  },
);

test("an underscore typed after an escaped one in inline code is plain text", () => {
  const state = EditorState.create({ doc: parseMarkdown("[@ada\\_x](/x)") });
  const coded = state.apply(state.tr.addMark(1, 7, marks.code.create()));
  const typed = coded.apply(coded.tr.insertText("_", 6));
  const { doc } = typed.apply(typed.tr.removeMark(1, 8, marks.code));
  const typedWithoutCode = state.apply(state.tr.insertText("_", 6)).doc;
  expect(doc.toJSON()).toEqual(typedWithoutCode.toJSON());
  expect(serverMentions(serializeMarkdown(doc))).toEqual(["ada"]);
});

describe("excerptOf", () => {
  const preview = (markdown: string) => excerptOf(markdown, () => undefined);
  test("extracts plain text from fenced code, long image addresses, mentions, and links before truncating", () => {
    expect(preview("```javascript\nconst cache_key = user_id;\n```")).toBe(
      "const cache_key = user_id;",
    );
    const longUrl = `https://example.test/${"a".repeat(360)}.png`;
    expect(preview(`See ![Valve diagram](${longUrl}) first.`)).toBe(
      "See Valve diagram first.",
    );
    expect(preview(`![](${longUrl})`)).toBe("Image");
    expect(
      preview(
        "Ask @coder_one about **bold** and [the guide](https://example.test).",
      ),
    ).toBe("Ask @coder_one about bold and the guide.");
    const longEmoji = `${"🌿".repeat(205)}`;
    const clipped = preview(longEmoji);
    expect([...clipped]).toHaveLength(200);
    expect(clipped.endsWith("…")).toBe(true);
  });
});
