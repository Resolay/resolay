const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const queryTokens =
  /(?<=^|[\s!&|()<"])-(?:"[^"]*(?:"|$)|[^\s"]+)|"([^"]*)(?:"|$)|([^\s"]+)/g;

function patternOf(query: string, markdown = false): string {
  const space = markdown ? "[\\s*_`~]+" : "\\s+";
  const terms = [...query.matchAll(queryTokens)].flatMap(([, phrase, word]) => {
    const text = (phrase ?? word ?? "").trim();
    if (!text || (word && /^or$/i.test(word) && query.trim() !== word))
      return [];
    const normalized = text.normalize("NFKC");
    return normalized === text ? [text] : [text, normalized];
  });
  const pattern = terms
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&").replace(/\s+/g, space))
    .join("|");
  return pattern && /"|(^|[\s!&|()<])-|\sor[\s(]/i.test(query)
    ? `(?<![\\p{L}\\p{N}])(?:${pattern})(?![\\p{L}\\p{N}])`
    : pattern;
}

export function splitAtMatches(text: string, query: string): string[] {
  const pattern = patternOf(query);
  if (pattern === "") return [text];
  const segments = [...graphemes.segment(text)];
  const normalized = segments.map(({ segment }) => segment.normalize("NFKC"));
  const spans = segments.flatMap(({ segment, index }, i) =>
    Array(normalized[i]?.length ?? 0).fill([index, index + segment.length]),
  ) as [number, number][];
  const ranges: [number, number][] = [];
  for (const match of normalized
    .join("")
    .matchAll(new RegExp(pattern, "giu"))) {
    const [start] = spans[match.index] ?? [0];
    const [, end] = spans[match.index + match[0].length - 1] ?? [0, start];
    const previous = ranges.at(-1);
    if (previous && start < previous[1])
      previous[1] = Math.max(previous[1], end);
    else ranges.push([start, end]);
  }
  if (!ranges.length && text !== normalized.join(""))
    return text.split(new RegExp(`(${pattern})`, "iu"));
  let cursor = 0;
  const parts = ranges.flatMap(([start, end]) => {
    const slice = [text.slice(cursor, start), text.slice(start, end)];
    cursor = end;
    return slice;
  });
  return [...parts, text.slice(cursor)];
}

export function excerptWindow(markdown: string, query: string, from = 0) {
  const pattern = patternOf(query, true);
  if (!pattern) return null;
  const step = (s: string, i: number) =>
    i + (i + 1 < s.length && (s.charCodeAt(i) & 0xfc00) === 0xd800 ? 2 : 1);
  const find = (s: string) => {
    const re = new RegExp(pattern, "giu");
    re.lastIndex = Math.min(from, s.length);
    const m = re.exec(s);
    return m && { src: s, hit: m.index };
  };
  const found = find(markdown) ?? find(markdown.normalize("NFKC"));
  if (!found) return null;
  const { src, hit } = found;
  let start = hit;
  for (let n = 300; n > 0 && start > 0; n--)
    start -=
      start > 1 && (src.charCodeAt(start - 1) & 0xfc00) === 0xdc00 ? 2 : 1;
  let end = hit;
  for (let n = 600; n > 0 && end < src.length; n--) end = step(src, end);
  return {
    text: src.slice(start, end),
    cutStart: start > 0,
    cutEnd: end < src.length,
    next: end - 300,
  };
}

export function matchExcerpt(
  markdown: string,
  query: string,
  limit = 90,
): string | null {
  for (let from = 0; ; ) {
    const win = excerptWindow(markdown, query, from);
    if (!win) return null;
    const plain = win.text
      .replace(
        /```[^\n]*\n?|~~~[^\n]*\n?|^[ \t]*(?:\|?(?:[ \t]*:?-+:?[ \t]*\|)+|(?:[-*_][ \t]*){3,})[ \t]*$/gm,
        " ",
      )
      .replace(/!?\[([^[\]]*)\]\([^)]*\)/g, "$1")
      .replace(
        /^[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]*|(?:[-*+]|\d+\.)[ \t]+(?:\[[ xX]\][ \t]+)?)|[*`~]|(?<!\w)_+|_+(?!\w)/gm,
        "",
      )
      .replace(/\\([\\`*{}[\]()#+\-.!_>~|])/g, "$1")
      .replace(/[|\s]+/g, " ")
      .trim();
    const parts = splitAtMatches(plain, query);
    if (parts.length < 2) {
      if (!win.cutEnd) return null;
      from = win.next;
      continue;
    }
    const units = [...graphemes.segment(plain)].map(({ segment }) => segment);
    const before = [...graphemes.segment(parts[0] ?? "")].length;
    const length = [...graphemes.segment(parts[1] ?? "")].length;
    const width = Math.max(limit, length);
    const context = Math.min(Math.floor(limit / 3), width - length);
    const start = Math.max(0, Math.min(before - context, units.length - width));
    const end = start + width;
    return `${win.cutStart || start > 0 ? "…" : ""}${units.slice(start, end).join("").trim()}${win.cutEnd || end < units.length ? "…" : ""}`;
  }
}
