import { schema as commonMark } from "prosemirror-markdown";
import {
  type DOMOutputSpec,
  type MarkType,
  type NodeType,
  Schema,
} from "prosemirror-model";
import { tableNodes } from "prosemirror-tables";
import { safeHref } from "./links.ts";

export type CellAlignment = "left" | "center" | "right" | null;

const handlePattern = /^[a-z0-9][a-z0-9_-]{0,38}$/i;

const tables = tableNodes({
  tableGroup: "block",
  cellContent: "inline*",
  cellAttributes: {
    align: {
      default: null,
      getFromDOM: (dom) => dom.style.textAlign || null,
      setDOMAttr: (value, attrs) => {
        if (value !== null) attrs.style = `text-align: ${String(value)}`;
      },
    },
  },
});

const linkToDOM = (href: string): DOMOutputSpec => [
  "a",
  { href: safeHref(href), rel: "noopener noreferrer", target: "_blank" },
  0,
];

export const schema: Schema = new Schema({
  nodes: commonMark.spec.nodes
    .update("paragraph", {
      ...commonMark.spec.nodes.get("paragraph"),
      toDOM: () => ["p", { dir: "auto" }, 0],
    })
    .update("heading", {
      ...commonMark.spec.nodes.get("heading"),
      content: "inline*",
      toDOM: (node) => [`h${node.attrs.level}`, { dir: "auto" }, 0],
    })
    .update("bullet_list", {
      ...commonMark.spec.nodes.get("bullet_list"),
      attrs: { tight: { default: true }, bullet: { default: "-" } },
    })
    .update("ordered_list", {
      ...commonMark.spec.nodes.get("ordered_list"),
      attrs: { order: { default: 1 }, tight: { default: true } },
    })
    .update("list_item", {
      content: "paragraph block*",
      defining: true,
      attrs: { checked: { default: null } },
      parseDOM: [
        {
          tag: "li",
          getAttrs: (dom) => ({
            checked: dom.hasAttribute("data-checked")
              ? dom.getAttribute("data-checked") === "true"
              : null,
          }),
        },
      ],
      toDOM: (node) => [
        "li",
        node.attrs.checked === null
          ? {}
          : { "data-checked": String(node.attrs.checked) },
        0,
      ],
    })
    .update("image", {
      inline: true,
      group: "inline",
      attrs: { src: {}, alt: { default: null }, title: { default: null } },
      toDOM: (node) => [
        "span",
        { class: "md-image", title: node.attrs.src },
        node.attrs.alt || node.attrs.src,
      ],
    })
    .addToEnd("mention", {
      inline: true,
      group: "inline",
      atom: true,
      selectable: false,
      attrs: {
        handle: {
          validate: (handle) => {
            if (typeof handle !== "string" || !handlePattern.test(handle)) {
              throw new RangeError(`${String(handle)} is not a handle`);
            }
          },
        },
      },
      parseDOM: [
        {
          tag: "span[data-mention]",
          getAttrs: (dom) => {
            const handle = dom.getAttribute("data-mention") ?? "";
            return handlePattern.test(handle) ? { handle } : false;
          },
        },
      ],
      toDOM: (node) => [
        "span",
        { "data-mention": node.attrs.handle, class: "md-mention" },
        `@${node.attrs.handle}`,
      ],
    })
    .append(tables),
  marks: commonMark.spec.marks
    .update("link", {
      attrs: { href: {}, title: { default: null } },
      inclusive: false,
      parseDOM: [
        {
          tag: "a[href]",
          getAttrs: (dom) => {
            const href = safeHref(dom.getAttribute("href") ?? "");
            return href === null
              ? false
              : { href, title: dom.getAttribute("title") };
          },
        },
      ],
      toDOM: (mark) => linkToDOM(mark.attrs.href),
    })
    .addBefore("code", "strike", {
      parseDOM: [{ tag: "s" }, { tag: "del" }, { tag: "strike" }],
      toDOM: () => ["s", 0],
    })
    .addToEnd("escaped_underscore", {
      inclusive: false,
      parseDOM: [{ tag: "span[data-escaped-underscore]" }],
      toDOM: () => ["span", { "data-escaped-underscore": "" }, 0],
    }),
});

function nodeType(name: string): NodeType {
  const type = schema.nodes[name];
  if (type === undefined) throw new Error(`The schema has no ${name} node`);
  return type;
}

export const nodes = {
  doc: nodeType("doc"),
  paragraph: nodeType("paragraph"),
  heading: nodeType("heading"),
  blockquote: nodeType("blockquote"),
  codeBlock: nodeType("code_block"),
  horizontalRule: nodeType("horizontal_rule"),
  bulletList: nodeType("bullet_list"),
  orderedList: nodeType("ordered_list"),
  listItem: nodeType("list_item"),
  hardBreak: nodeType("hard_break"),
  image: nodeType("image"),
  mention: nodeType("mention"),
  table: nodeType("table"),
  tableRow: nodeType("table_row"),
  tableHeader: nodeType("table_header"),
  tableCell: nodeType("table_cell"),
};

function markType(name: string): MarkType {
  const type = schema.marks[name];
  if (type === undefined) throw new Error(`The schema has no ${name} mark`);
  return type;
}

export const marks = {
  em: markType("em"),
  strong: markType("strong"),
  strike: markType("strike"),
  code: markType("code"),
  link: markType("link"),
  escapedUnderscore: markType("escaped_underscore"),
};
