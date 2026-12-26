import {
  activityExcerptLength,
  addressWhitespace,
  applyLinkRules,
} from "@resolay/schema";
import MarkdownIt, {
  type StateCore,
  type StateInline,
  type Token,
} from "markdown-it";
import {
  defaultMarkdownParser,
  defaultMarkdownSerializer,
  MarkdownParser,
  MarkdownSerializer,
  type MarkdownSerializerState,
} from "prosemirror-markdown";
import { Fragment, Mark, type Node } from "prosemirror-model";
import { safeHref } from "./links.ts";
import { type CellAlignment, marks, nodes, schema } from "./schema.ts";

const mentionPattern = /(?<![\w@.-])@([a-z0-9][a-z0-9_-]{0,38})/gi;

const endsInHandle = /(?<![\w@.-])@[a-z0-9][a-z0-9_-]{0,37}$/i;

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

function markEscapedUnderscores(tokens: readonly Token[]): void {
  let text = "";
  for (const token of tokens) {
    if (
      token.type === "text_special" &&
      token.content === "_" &&
      endsInHandle.test(text.slice(-40))
    ) {
      token.type = "escaped_underscore";
    }
    text = token.type.startsWith("text") ? text + token.content : "";
  }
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
    markEscapedUnderscores(block.children);
  }
}

const mentionBeforeOpeningUnderscore =
  /(?<![\w@.-])@[a-z0-9][a-z0-9_-]{0,36}-$/i;

function keepMentionUnderscores(state: StateInline, silent: boolean): boolean {
  if (
    silent ||
    state.src[state.pos] !== "_" ||
    !mentionBeforeOpeningUnderscore.test(
      state.src.slice(Math.max(0, state.pos - 40), state.pos),
    )
  ) {
    return false;
  }
  const underscores = state.push("text", "", 0);
  while (state.src[state.pos] === "_") {
    underscores.content += "_";
    state.pos++;
  }
  return true;
}

const emptyTitle = "\0";

const tokenizer = new MarkdownIt("commonmark", { html: false, linkify: true })
  .enable(["table", "strikethrough", "linkify"])
  .use(applyLinkRules)
  .use((md) => {
    md.core.ruler.before("text_join", "task_list_items", markTaskListItems);
    md.core.ruler.before("text_join", "mentions", markMentions);
    md.inline.ruler.before(
      "emphasis",
      "mention_underscores",
      keepMentionUnderscores,
    );
    const { parseLinkTitle } = md.helpers;
    md.helpers = {
      ...md.helpers,
      parseLinkTitle: (...args) => {
        const title = parseLinkTitle(...args);
        return title.ok && title.str === ""
          ? { ...title, str: emptyTitle }
          : title;
      },
    };
  });
tokenizer.linkify.set({ fuzzyLink: false, fuzzyEmail: false });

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

function titleOf(token: Token) {
  const title = token.attrGet("title");
  return title === emptyTitle ? "" : title;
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
  link: {
    mark: "link",
    getAttrs: (token) => ({
      href: token.attrGet("href"),
      title: titleOf(token),
    }),
  },
  image: {
    node: "image",
    getAttrs: (token) => ({
      src: token.attrGet("src"),
      title: titleOf(token),
      alt: token.children?.[0]?.content || null,
    }),
  },
  s: { mark: "strike" },
  escaped_underscore: { mark: "escaped_underscore", noCloseToken: true },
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

export function mentions(markdown: string, handle: string): boolean {
  if (!markdown.toLowerCase().includes(`@${handle}`)) return false;
  let found = false;
  parseMarkdown(markdown).descendants(({ type, attrs }) => {
    found ||= type === nodes.mention && attrs.handle.toLowerCase() === handle;
  });
  return found;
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

const betweenLeadingUnderscores = /(?<=(?<!\w)_+)(?=_)/;

const writeText = (
  state: MarkdownSerializerState,
  text: string,
  parent: Node,
  index: number,
): void => {
  const previous = parent.maybeChild(index - 1);
  const joinsMention =
    previous?.type === nodes.mention &&
    Mark.sameSet(previous.marks, parent.child(index).marks);
  const write = (part: string) => {
    for (const piece of part.split(betweenLeadingUnderscores)) {
      if (piece !== "") defaultText(state, schema.text(piece), parent, index);
    }
  };
  let start = 0;
  for (const match of text.matchAll(mentionPattern)) {
    if (!match[0].includes("_") || (match.index === 0 && joinsMention)) {
      continue;
    }
    write(text.slice(start, match.index));
    state.text(match[0], false);
    start = match.index + match[0].length;
  }
  write(text.slice(start));
};

function linkTarget(destination: string, title: string | null): string {
  const target =
    addressWhitespace.test(destination) ||
    (destination === "" && title !== null)
      ? `<${destination
          .replace(/&(?=#?[0-9A-Za-z]+;)|[<>\\]/g, "\\$&")
          .replace(/[\r\n]/g, (char) => `&#${char.charCodeAt(0)};`)}>`
      : destination.replace(/&(?=#?[0-9A-Za-z]+;)|[()<>\\]/g, (char) =>
          "()&".includes(char) ? `\\${char}` : encodeURIComponent(char),
        );
  return title === null
    ? target
    : `${target} "${title.replace(/&(?=#?[0-9A-Za-z]+;)|[\\"]/g, "\\$&")}"`;
}

const serializer: MarkdownSerializer = new MarkdownSerializer(
  {
    ...defaultMarkdownSerializer.nodes,
    text(state, node, parent, index) {
      const text = node.text ?? "";
      if (node.marks.some((mark) => mark.type.name === "link")) {
        writeText(state, text, parent, index);
        return;
      }
      const previous = index > 0 ? parent.child(index - 1) : null;
      const previousText = previous?.textContent ?? "";
      const escapeLeadingAt =
        text.startsWith("@") &&
        previous?.isInline === true &&
        previous.type !== nodes.hardBreak &&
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
        writeText(state, text.slice(start, match.index), parent, index);
        state.text(`<${match.raw}>`, false);
        start = match.lastIndex;
      }
      writeText(state, text.slice(start), parent, index);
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
      const target = linkTarget(node.attrs.src, node.attrs.title);
      state.text(`![${state.esc(node.attrs.alt ?? "")}](${target})`, false);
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
        if (mark.attrs.title === "" || /[\p{Cc}\s<>]/u.test(mark.attrs.href)) {
          return "[";
        }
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
        return `](${linkTarget(mark.attrs.href, mark.attrs.title)})`;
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
    escaped_underscore: { open: "", close: "", mixable: true },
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

function withoutEscapesInCode(node: Node): Node {
  if (marks.code.isInSet(node.marks)) {
    return node.mark(marks.escapedUnderscore.removeFromSet(node.marks));
  }
  return node.isLeaf
    ? node
    : node.copy(Fragment.from(node.children.map(withoutEscapesInCode)));
}

export function serializeMarkdown(doc: Node): string {
  return serializer.serialize(withoutEscapesInCode(doc)).trimEnd();
}

export function excerptOf(
  markdown: string,
  personName: (handle: string) => string | undefined,
): string {
  const doc = parseMarkdown(markdown);
  const text = doc.textBetween(0, doc.content.size, " ", ({ type, attrs }) => {
    if (type.name === "image") return attrs.alt || attrs.src;
    if (type.name !== "mention") return " ";
    return personName(attrs.handle.toLowerCase()) ?? `@${attrs.handle}`;
  });
  const points = [...text.replace(/\s+/gu, " ").trim()];
  return points.length > activityExcerptLength
    ? `${points.slice(0, activityExcerptLength - 1).join("")}…`
    : points.join("");
}
