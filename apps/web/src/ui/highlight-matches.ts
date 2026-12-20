type Match = { start: number; end: number };
type HighlightPart = { start: number; text: string; matched: boolean };

export function splitHighlights(
  text: string,
  terms: readonly string[],
): HighlightPart[] {
  const lower = text.toLowerCase();
  const matches: Match[] = [];
  let originalOffsets: Match[] | undefined;
  if (lower.length !== text.length) {
    originalOffsets = [];
    let start = 0;
    for (const character of text) {
      const end = start + character.length;
      for (let index = 0; index < character.toLowerCase().length; index++) {
        originalOffsets.push({ start, end });
      }
      start = end;
    }
  }

  for (const term of terms) {
    const needle = term.toLowerCase();
    if (needle === "") continue;
    for (
      let start = lower.indexOf(needle);
      start !== -1;
      start = lower.indexOf(needle, start + needle.length)
    ) {
      const end = start + needle.length;
      matches.push({
        start: originalOffsets?.[start]?.start ?? start,
        end: originalOffsets?.[end - 1]?.end ?? end,
      });
    }
  }

  const ranges: Match[] = [];
  for (const match of matches.sort((a, b) => a.start - b.start)) {
    const previous = ranges.at(-1);
    if (previous !== undefined && match.start < previous.end) {
      previous.end = Math.max(previous.end, match.end);
    } else {
      ranges.push(match);
    }
  }

  const parts: HighlightPart[] = [];
  let start = 0;
  for (const range of ranges) {
    if (start < range.start) {
      parts.push({
        start,
        text: text.slice(start, range.start),
        matched: false,
      });
    }
    parts.push({
      start: range.start,
      text: text.slice(range.start, range.end),
      matched: true,
    });
    start = range.end;
  }
  if (start < text.length)
    parts.push({ start, text: text.slice(start), matched: false });
  return parts;
}
