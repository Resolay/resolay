import type MarkdownIt from "markdown-it";

const lazyLineLimit = 10_000;

export function limitLazyLines(
  markdown: InstanceType<typeof MarkdownIt>,
): void {
  markdown.block.ruler.push(
    "limit_lazy_lines",
    ({ parentType, env }, _line, _end, silent) => {
      if (!silent || parentType !== "blockquote") return false;
      const lazyLines = Number(env.lazyLines ?? 0) + 1;
      env.lazyLines = lazyLines;
      return lazyLines > lazyLineLimit;
    },
    { alt: ["blockquote"] },
  );
}
