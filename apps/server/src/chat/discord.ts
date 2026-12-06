import {
  type ChatNotice,
  chatContent,
  renderSegments,
  renderWithin,
  type Segment,
} from "./content.ts";

const limits = { content: 2000, title: 256, description: 4096 };

const markdownEscapes: [pattern: RegExp, replacement: string][] = [
  [/[\\*_~|`[\]<>]/g, "\\$&"],
  [/^([ \t]*)([#-])/gm, "$1\\$2"],
  [/^([ \t]*\d+)\./gm, "$1\\."],
];

function escaped(text: string): string {
  return markdownEscapes.reduce(
    (escapedText, [pattern, replacement]) =>
      escapedText.replace(pattern, replacement),
    text,
  );
}

function markdown(segments: Segment[]): string {
  return renderSegments(segments, {
    text: escaped,
    link: (text, href) => `[${text}](${href})`,
  });
}

export function discordLine(line: Segment[]) {
  return {
    content: renderWithin(line, markdown, limits.content),
    allowed_mentions: { parse: [] },
  };
}

export function discordMessage(notice: ChatNotice) {
  const { line, excerpt, color } = chatContent(notice);
  const { identifier, title } = notice.task;
  const { content, allowed_mentions } = discordLine(line);
  return {
    content,
    embeds: [
      {
        title: renderWithin(
          [{ text: `${identifier} ${title}` }],
          markdown,
          limits.title,
        ),
        url: notice.taskUrl,
        ...(excerpt && {
          description: renderWithin(excerpt, markdown, limits.description),
        }),
        color,
      },
    ],
    allowed_mentions,
  };
}
