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
type Keep = (text: string) => string;

function inlineText(token: Token, keep: Keep): string {
  switch (token.type) {
    case "softbreak":
    case "hardbreak":
      return " ";
    case "text":
      if (token.level === 0) return token.content;
      return token.content.replace(/\S+/gu, keep);
    case "code_inline":
      return keep(token.content);
    case "image": {
      const alt = token.children?.map((c) => inlineText(c, String)).join("");
      return (alt?.trim() || "Image").replace(/\S+/gu, keep);
    }
    default:
      return "";
  }
}

function blockText(token: Token, keep: Keep): string {
  switch (token.type) {
    case "inline":
      return token.children?.map((c) => inlineText(c, keep)).join("") ?? "";
    case "fence":
    case "code_block":
      return token.content.split("\n").map(keep).join("\n");
    case "td_open":
    case "td_close":
    case "th_open":
    case "th_close":
      return "\t";
    default:
      return "\n";
  }
}

const cutLink =
  /!?\[([^[\]\n\t]*)(?:\](?:\([^)\p{Cc}]*|\[[^\]\p{Cc}]*)?)?\s*$/u;
const cutMark =
  /(?<![\p{L}\p{N}\0*_~`])(\*+|_+|~~+|`+)(?=[\p{L}\p{N}\0])(?!.*\1)(?=[^\n\t]*\s*$)/gu;

export function excerpt(
  body: string,
  { length, separator }: { length: number; separator: " " | "\n" },
): { text: string; cut: boolean } {
  const parsedLength = 4 * length;
  const start = [...body.slice(0, 2 * parsedLength)]
    .slice(0, parsedLength)
    .join("");
  const kept: string[] = [];
  const keep = (text: string) => (text.trim() && kept.push(text) ? "\0" : " ");
  const raw = markdown
    .parse(start, { length })
    .map((token) => blockText(token, keep))
    .join("");
  const lines = (
    start.length < body.length
      ? raw.replace(cutLink, "$1").replace(cutMark, "")
      : raw
  )
    .split("\n")
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter(Boolean)
    .join(separator)
    .replaceAll("\0", () => kept.shift() ?? "");
  const text = separator === " " ? lines.replace(/\s+/gu, " ").trim() : lines;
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
