import MarkdownIt, { type StateCore, type Token } from "markdown-it";
import {
  defaultMarkdownParser,
  defaultMarkdownSerializer,
  MarkdownParser,
  MarkdownSerializer,
} from "prosemirror-markdown";
import type { Node } from "prosemirror-model";
import { safeHref } from "./links.ts";
import { type CellAlignment, nodes, schema } from "./schema.ts";

const mentionPattern = /(?<![\w@.-])@([a-z0-9][a-z0-9_-]{0,38})/gi;

const taskMarker = /^\[([ xX])\](?:\s+|$)/;

function markTaskListItems(state: StateCore): void {
  const { tokens } = state;
  for (let index = 0; index + 2 < tokens.length; index++) {
    const [item, paragraph, inline] = tokens.slice(index, index + 3);
    if (
      item?.type !== "list_item_open" ||
      paragraph?.type !== "paragraph_open" ||
      inline?.type !== "inline"
    ) {
      continue;
    }
    const first = inline.children?.[0];
    const marker =
      first?.type === "text" ? taskMarker.exec(first.content) : null;
    if (first === undefined || marker === null) continue;
    item.meta = { checked: marker[1] !== " " };
    first.content = first.content.slice(marker[0].length);
  }
}

function splitMentions(text: Token, state: StateCore): Token[] {
  const parts: Token[] = [];
  let consumed = 0;
  const textToken = (content: string) => {
    const token = new state.Token("text", "", 0);
    token.content = content;
    return token;
  };
  for (const match of text.content.matchAll(mentionPattern)) {
    if (match.index > consumed) {
      parts.push(textToken(text.content.slice(consumed, match.index)));
    }
    const mention = new state.Token("mention", "", 0);
    mention.meta = { handle: match[1] };
    parts.push(mention);
    consumed = match.index + match[0].length;
  }
  if (parts.length === 0) return [text];
  if (consumed < text.content.length) {
    parts.push(textToken(text.content.slice(consumed)));
  }
  return parts;
}

function markMentions(state: StateCore): void {
  for (const block of state.tokens) {
    if (block.type !== "inline" || block.children === null) continue;
    let linkDepth = 0;
    block.children = block.children.flatMap((token) => {
      if (token.type === "link_open") linkDepth++;
      if (token.type === "link_close") linkDepth--;
      return token.type === "text" && linkDepth === 0
        ? splitMentions(token, state)
        : [token];
    });
  }
}

const tokenizer = new MarkdownIt("commonmark", { html: false, linkify: true })
  .enable(["table", "strikethrough", "linkify"])
  .use((md) => {
    md.core.ruler.before("text_join", "task_list_items", markTaskListItems);
    md.core.ruler.before("text_join", "mentions", markMentions);
  });
tokenizer.linkify.set({ fuzzyLink: false, fuzzyEmail: false });
tokenizer.validateLink = (url) => safeHref(url) !== null;

function listIsTight(tokens: readonly Token[], index: number): boolean {
  for (const token of tokens.slice(index + 1)) {
    if (token.type !== "list_item_open") return token.hidden;
  }
  return false;
}

function alignmentOf(token: Token): CellAlignment {
  const align = /text-align:\s*(left|center|right)/.exec(
    String(token.attrGet("style") ?? ""),
  )?.[1];
  return align === "left" || align === "center" || align === "right"
    ? align
    : null;
}

const parser = new MarkdownParser(schema, tokenizer, {
  ...defaultMarkdownParser.tokens,
  bullet_list: {
    block: "bullet_list",
    getAttrs: (token, tokens, index) => ({
      tight: listIsTight(tokens, index),
      bullet: token.markup,
    }),
  },
  ordered_list: {
    block: "ordered_list",
    getAttrs: (token, tokens, index) => ({
      order: Number(token.attrGet("start") ?? 1),
      tight: listIsTight(tokens, index),
    }),
  },
  list_item: {
    block: "list_item",
    getAttrs: (token) => ({ checked: token.meta?.checked ?? null }),
  },
  s: { mark: "strike" },
  table: { block: "table" },
  thead: { ignore: true },
  tbody: { ignore: true },
  tr: { block: "table_row" },
  th: {
    block: "table_header",
    getAttrs: (token) => ({ align: alignmentOf(token) }),
  },
  td: {
    block: "table_cell",
    getAttrs: (token) => ({ align: alignmentOf(token) }),
  },
  mention: {
    node: "mention",
    getAttrs: (token) => ({ handle: token.meta?.handle }),
  },
});

export function textLinksAgain(text: string): boolean {
  if (/^[^\s<>@]+@[^\s<>@]+$/.test(text)) {
    const email = parseMarkdown(`<${text}>`).firstChild?.firstChild;
    if (
      email?.text === text &&
      email.marks.some(
        (mark) =>
          mark.type.name === "link" &&
          String(mark.attrs.href).startsWith("mailto:"),
      )
    )
      return true;
  }
  const doc = parseMarkdown(text);
  const paragraph = doc.childCount === 1 ? doc.firstChild : null;
  return (
    paragraph?.isTextblock === true &&
    paragraph.childCount === 1 &&
    paragraph.firstChild?.isText === true &&
    paragraph.textContent === text &&
    paragraph.firstChild.marks.some((mark) => mark.type.name === "link")
  );
}

export function parseMarkdown(markdown: string): Node {
  return parser.parse(markdown);
}

const checkbox = (item: Node | null): string =>
  item === null || item.attrs.checked === null
    ? ""
    : item.attrs.checked
      ? "[x] "
      : "[ ] ";

const separator: Record<string, string> = {
  left: ":---",
  center: ":---:",
  right: "---:",
};

const entityOrAutolinkStart =
  /&(?=#?[0-9A-Za-z]+;)|<(?=[A-Za-z][\w+.-]*:|[^\s<>@]+@)/g;
const defaultLink = defaultMarkdownSerializer.marks.link;
const defaultText = defaultMarkdownSerializer.nodes.text;
if (defaultLink === undefined || defaultText === undefined) {
  throw new Error(
    "Default Markdown serializer is missing link or text support.",
  );
}

const serializer: MarkdownSerializer = new MarkdownSerializer(
  {
    ...defaultMarkdownSerializer.nodes,
    text(state, node, parent, index) {
      const text = node.text ?? "";
      if (node.marks.some((mark) => mark.type.name === "link")) {
        defaultText(state, node, parent, index);
        return;
      }
      const previous = index > 0 ? parent.child(index - 1) : null;
      const previousText = previous?.textContent ?? "";
      const escapeLeadingAt =
        text.startsWith("@") &&
        previous?.isInline === true &&
        previous.marks.some((mark) => mark.type.name === "link") &&
        (!previous.isText || /[\w@.-]$/.test(previousText));
      let start = 0;
      if (escapeLeadingAt) {
        const leadingAtCount = /^@+/.exec(text)?.[0].length ?? 0;
        state.text("&#64;".repeat(leadingAtCount), false);
        start = leadingAtCount;
      }
      for (const match of tokenizer.linkify.match(text) ?? []) {
        if (safeHref(match.url) === null) continue;
        if (!/^[a-z][a-z0-9+.-]*:[^\s<>]*$/i.test(match.raw)) continue;
        state.text(text.slice(start, match.index));
        state.text(`<${match.raw}>`, false);
        start = match.lastIndex;
      }
      state.text(text.slice(start));
    },
    bullet_list(state, node) {
      state.renderList(
        node,
        "  ",
        (index) => `${node.attrs.bullet} ${checkbox(node.maybeChild(index))}`,
      );
    },
    ordered_list(state, node) {
      const start: number = node.attrs.order;
      const width = String(start + node.childCount - 1).length;
      state.renderList(node, " ".repeat(width + 2), (index) => {
        const number = String(start + index);
        return `${" ".repeat(width - number.length)}${number}. ${checkbox(node.maybeChild(index))}`;
      });
    },
    mention(state, node) {
      state.text(`@${node.attrs.handle}`, false);
    },
    image(state, node) {
      const title = node.attrs.title
        ? ` "${node.attrs.title.replace(/"/g, '\\"')}"`
        : "";
      const src = node.attrs.src.replace(/[()]/g, "\\$&");
      state.text(
        `![${state.esc(node.attrs.alt ?? "")}](${src}${title})`,
        false,
      );
    },
    hard_break(state, node, parent, index) {
      const followedByContent = parent.children
        .slice(index + 1)
        .some((next) => next.type !== node.type);
      if (followedByContent) state.text("\\\n", false);
    },
    table(state, node) {
      const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
      const [header, ...body] = node.children.map((row) => row.children);
      const lines = [
        line((header ?? []).map(cellMarkdown)),
        line(
          (header ?? []).map((cell) => separator[cell.attrs.align] ?? "---"),
        ),
        ...body.map((cells) => line(cells.map(cellMarkdown))),
      ];
      state.text(lines.join("\n"), false);
      state.closeBlock(node);
    },
  },
  {
    ...defaultMarkdownSerializer.marks,
    link: {
      open(state, mark, parent, index) {
        const open = defaultLink.open;
        return typeof open === "function"
          ? open(state, mark, parent, index)
          : open;
      },
      close(state, mark, parent, index) {
        const close = defaultLink.close;
        const defaultClosing =
          typeof close === "function"
            ? close(state, mark, parent, index)
            : close;
        if (defaultClosing === ">") return defaultClosing;
        const href = String(mark.attrs.href).replace(
          /&(?=#?[0-9A-Za-z]+;)|[ ()<>\\]/g,
          (char) =>
            char === "(" || char === ")"
              ? `\\${char}`
              : char === "&"
                ? "&amp;"
                : encodeURIComponent(char),
        );
        const title =
          mark.attrs.title != null
            ? ` "${String(mark.attrs.title).replace(/&(?=#?[0-9A-Za-z]+;)|[\\"]/g, (char) => (char === "&" ? "&amp;" : `\\${char}`))}"`
            : "";
        return `](${href}${title})`;
      },
      mixable: true,
    },
    code: {
      ...defaultMarkdownSerializer.marks.code,
      open(state, mark, parent, index) {
        const open = defaultMarkdownSerializer.marks.code?.open;
        const delimiter =
          typeof open === "function"
            ? open(state, mark, parent, index)
            : (open ?? "`");
        const text = parent.child(index).text ?? "";
        return `${delimiter}${/^ .* $/s.test(text) && /[^ ]/.test(text) && !delimiter.endsWith(" ") ? " " : ""}`;
      },
      close(state, mark, parent, index) {
        const close = defaultMarkdownSerializer.marks.code?.close;
        const delimiter =
          typeof close === "function"
            ? close(state, mark, parent, index)
            : (close ?? "`");
        const text = parent.child(index - 1).text ?? "";
        return `${/^ .* $/s.test(text) && /[^ ]/.test(text) && !delimiter.startsWith(" ") ? " " : ""}${delimiter}`;
      },
    },
    strike: {
      open: "~~",
      close: "~~",
      mixable: true,
      expelEnclosingWhitespace: true,
    },
  },
  { escapeExtraCharacters: entityOrAutolinkStart },
);

function cellMarkdown(cell: Node): string {
  return serializer
    .serialize(
      nodes.doc.create(null, nodes.paragraph.create(null, cell.content)),
    )
    .replace(/\\?\n/g, " ")
    .replace(/\|/g, "\\|");
}

export function serializeMarkdown(doc: Node): string {
  return serializer.serialize(doc).trimEnd();
}
