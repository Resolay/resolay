import {
  type ChatNotice,
  chatContent,
  renderSegments,
  renderWithin,
  type Segment,
} from "./content.ts";

const limits = { text: 4000, sectionText: 3000 };

function escaped(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function mrkdwn(segments: Segment[]): string {
  return renderSegments(segments, {
    text: escaped,
    link: (text, href) => `<${href}|${text}>`,
  });
}

function plain(segments: Segment[]): string {
  return renderSegments(segments, { text: escaped, link: (text) => text });
}

function section(segments: Segment[]) {
  return {
    type: "section",
    text: {
      type: "mrkdwn",
      text: renderWithin(segments, mrkdwn, limits.sectionText),
    },
  };
}

export function slackLine(line: Segment[]) {
  return {
    text: renderWithin(line, plain, limits.text),
    blocks: [section(line)],
  };
}

export function slackMessage(notice: ChatNotice) {
  const { line, excerpt } = chatContent(notice);
  const { text, blocks } = slackLine(line);
  const note = {
    type: "plain_text",
    text: renderWithin(excerpt ?? [], plain, limits.sectionText),
    emoji: false,
  };
  return {
    text,
    blocks: [...blocks, ...(excerpt ? [{ type: "section", text: note }] : [])],
  };
}
