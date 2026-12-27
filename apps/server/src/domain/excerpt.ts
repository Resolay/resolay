import { activityExcerptLength } from "@resolay/schema";
import MarkdownIt from "markdown-it";

export const parsedLength = 2_000;
const tableTokenLimit = 2_000;
const quoteLineLimit = 1_000;
const commentOrTag =
  /<!--[\s\S]*?-->|<\/?[a-z][a-z0-9-]*(?:\s+[a-z_:][\w:.-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/iy;
export const markdown = new MarkdownIt({ maxNesting: 20 });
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
    if (parentType === "table") return tokens.length > tableTokenLimit;
    if (parentType !== "blockquote") return false;
    const quoteLines = Number(env.quoteLines ?? 0) + 1;
    env.quoteLines = quoteLines;
    return quoteLines > quoteLineLimit;
  },
  { alt: ["blockquote"] },
);
type Token = ReturnType<typeof markdown.parse>[number];

function inlineText(tokens: Token[], breaks: " " | "\n"): string {
  let line = "";
  for (const { type, content, children } of tokens) {
    if (type === "code_inline") line += content;
    else if (type === "image") {
      const alt = inlineText(children ?? [], breaks);
      line += alt.trim() ? alt : `${alt}Image${alt}`;
    } else if (type === "text") {
      const text = content.replace(/\s+/gu, " ");
      line += line.endsWith(" ") ? text.trimStart() : text;
    } else if (
      type.endsWith("break") &&
      (breaks === "\n" || !line.endsWith(" "))
    ) {
      line += breaks;
    }
  }
  return line;
}

function blockText(tokens: Token[], breaks: " " | "\n"): string {
  const blocks: string[] = [];
  let target = blocks;
  for (const { type, content, children } of tokens) {
    if (type === "tr_open") target = [];
    else if (type === "tr_close") {
      blocks.push(target.filter(Boolean).join(" "));
      target = blocks;
    } else if (type === "inline") {
      target.push(inlineText(children ?? [], breaks).trim());
    } else if (type === "fence" || type === "code_block") {
      target.push(content.trim() && content.replace(/\n$/, ""));
    }
  }
  return blocks.filter(Boolean).join("\n");
}

export function excerpt(
  body: string,
  {
    length,
    separator,
    firstLine,
  }: {
    length: number;
    separator: " " | "\n";
    firstLine?: boolean;
  },
): { text: string; cut: boolean } {
  const start = [...body.slice(0, 2 * parsedLength)]
    .slice(0, parsedLength)
    .join("");
  const lines = blockText(markdown.parse(start, {}), firstLine ? "\n" : " ");
  const shown = firstLine
    ? (lines.split("\n").find((line) => line.trim()) ?? "")
    : lines;
  const text = separator === " " ? shown.replace(/\s+/gu, " ").trim() : shown;
  const points = [...text];
  return (start.length === body.length || (firstLine && shown !== lines)) &&
    points.length <= length
    ? { text, cut: false }
    : { text: points.slice(0, length - 1).join(""), cut: true };
}

export function lineExcerpt(
  body: string,
  options?: { length: number; firstLine: true },
): string {
  const { text, cut } = excerpt(body, {
    length: activityExcerptLength,
    separator: " ",
    ...options,
  });
  return cut && (text || !options) ? `${text}…` : text;
}
