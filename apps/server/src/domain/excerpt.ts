import { activityExcerptLength } from "@resolay/schema";
import MarkdownIt from "markdown-it";

const commentOrTag =
  /<!--[\s\S]*?-->|<\/?[a-z][a-z0-9-]*(?:\s+[a-z_:][\w:.-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/iy;
const markdown = new MarkdownIt({ maxNesting: 20 });
markdown.inline.ruler.at("html_inline", (state) => {
  if (state.src[state.pos] !== "<") return false;
  commentOrTag.lastIndex = state.pos;
  if (!commentOrTag.test(state.src)) return false;
  state.pos = commentOrTag.lastIndex;
  return true;
});
markdown.block.ruler.push(
  "end_table_or_quote",
  ({ parentType, tokens, env }, _line, _end, silent) => {
    if (!silent) return false;
    if (parentType === "table") return tokens.length > 10 * Number(env.length);
    if (parentType !== "blockquote") return false;
    const quoteLines = Number(env.quoteLines ?? 0) + 1;
    env.quoteLines = quoteLines;
    return quoteLines > 5 * Number(env.length);
  },
  { alt: ["blockquote"] },
);
type Token = ReturnType<typeof markdown.parse>[number];

function inlineText(token: Token): string {
  switch (token.type) {
    case "softbreak":
    case "hardbreak":
      return " ";
    case "text":
    case "code_inline":
      return token.content;
    case "image":
      return token.children?.map(inlineText).join("") ?? "";
    default:
      return "";
  }
}

function blockText(token: Token): string {
  switch (token.type) {
    case "inline":
      return token.children?.map(inlineText).join("") ?? "";
    case "fence":
    case "code_block":
      return token.content;
    case "td_open":
    case "td_close":
    case "th_open":
    case "th_close":
      return " ";
    default:
      return "\n";
  }
}

const cutLink = /!?\[([^[\]]*)(?:\](?:\([^)]*|\[[^\]]*)?)?$/u;
const cutMark =
  /(?<![\p{L}\p{N}*_~`])(\*+|_+|~~+|`+)(?=[\p{L}\p{N}])(?!.*\1)/gsu;

export function excerpt(
  body: string,
  { length, separator }: { length: number; separator: " " | "\n" },
): { text: string; cut: boolean } {
  const parsedLength = 4 * length;
  const start = [...body.slice(0, 2 * parsedLength)]
    .slice(0, parsedLength)
    .join("");
  const raw = markdown
    .parse(start, { length })
    .map(blockText)
    .join("")
    .split("\n")
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter(Boolean)
    .join(separator);
  const text =
    start.length < body.length
      ? raw.replace(cutLink, "$1").replace(cutMark, "").trim()
      : raw;
  const points = [...text];
  return start.length === body.length && points.length <= length
    ? { text, cut: false }
    : { text: points.slice(0, length - 1).join(""), cut: true };
}

export function lineExcerpt(body: string): string {
  const { text, cut } = excerpt(body, {
    length: activityExcerptLength,
    separator: " ",
  });
  return cut ? `${text}…` : text;
}
