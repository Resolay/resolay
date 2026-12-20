import type { Node } from "prosemirror-model";
import { describe, expect, test } from "vitest";
import { corpus } from "./corpus/index.ts";
import { parseMarkdown, serializeMarkdown } from "./format.ts";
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
])("link destination %s and title %s round-trip", (href, title) => {
  const doc = paragraph(
    schema.text("label", [marks.link.create({ href, title })]),
  );
  const loaded = parseMarkdown(serializeMarkdown(doc));
  expect(loaded.firstChild?.firstChild?.marks[0]?.attrs).toEqual({
    href,
    title,
  });
});

test("an autolink with an entity-shaped query round-trips", () => {
  const href = "https://example.test/?a=1&copy;=2";
  const doc = paragraph(schema.text(href, [marks.link.create({ href })]));
  expect(parseMarkdown(serializeMarkdown(doc)).toJSON()).toEqual(doc.toJSON());
});

const serverMentionPattern = /(?<![\w@.-])@([a-z0-9][a-z0-9_-]{0,38})/gi;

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
  const reloadedMentions: string[] = [];
  loaded.descendants((node) => {
    if (node.type === nodes.mention) reloadedMentions.push(node.attrs.handle);
  });
  expect(reloadedMentions).toEqual([]);
  expect(
    [...saved.matchAll(serverMentionPattern)].map(([, handle]) => handle),
  ).not.toContain("ada");
});
