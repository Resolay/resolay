import { type Content, renderSegments, type Segment } from "../chat/content.ts";

export type DigestGroup = { taskUrl: string; lines: Content[] };

type DigestLinks = {
  settings: URL;
  unsubscribePage: URL;
  oneClickUnsubscribe: URL;
};

type DigestMessage = {
  subject: string;
  text: string;
  html: string;
  headers: Record<string, string>;
};

const htmlEntities: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => htmlEntities[character] ?? "");
}

export const plain = (segments: Segment[]): string =>
  renderSegments(segments, { text: (text) => text, link: (text) => text });

const html = (segments: Segment[]): string =>
  renderSegments(segments, {
    text: (text) => escapeHtml(text).replaceAll("\n", "<br>"),
    link: (text, href) => `<a href="${escapeHtml(href)}">${text}</a>`,
  });

function linkHtml(url: URL, text: string): string {
  return `<a href="${escapeHtml(url.href)}">${escapeHtml(text)}</a>`;
}

function digestSubject(count: number): string {
  return `${count} unread ${count === 1 ? "notification" : "notifications"} in Resolay`;
}

function textBody(groups: readonly DigestGroup[], links: DigestLinks): string {
  const groupTexts = groups.map(({ taskUrl, lines }) =>
    [
      ...lines.flatMap(({ line, excerpt }) => [
        plain(line),
        ...(excerpt
          ? plain(excerpt)
              .split("\n")
              .map((excerptLine) => `> ${excerptLine}`)
          : []),
      ]),
      taskUrl,
    ].join("\n"),
  );
  return [
    ...groupTexts,
    [
      "-- ",
      `Settings > Notifications: ${links.settings.href}`,
      `Unsubscribe: ${links.unsubscribePage.href}`,
    ].join("\n"),
  ].join("\n\n");
}

function htmlBody(
  subject: string,
  groups: readonly DigestGroup[],
  links: DigestLinks,
): string {
  const groupHtml = groups.map(
    ({ lines }) =>
      `<ul>\n${lines
        .map(
          ({ line, excerpt }) =>
            `<li>${html(line)}${excerpt ? `<blockquote style="white-space:pre-wrap">${html(excerpt)}</blockquote>` : ""}</li>`,
        )
        .join("\n")}\n</ul>`,
  );
  return [
    "<!DOCTYPE html>",
    '<html><head><meta charset="utf-8">',
    `<title>${escapeHtml(subject)}</title></head><body>`,
    ...groupHtml,
    "<hr>",
    `<p>${linkHtml(links.settings, "Settings > Notifications")}</p>`,
    `<p>${linkHtml(links.unsubscribePage, "Unsubscribe")}</p>`,
    "</body></html>",
  ].join("\n");
}

export function digestMessage(
  groups: readonly DigestGroup[],
  links: DigestLinks,
): DigestMessage {
  const subject = digestSubject(
    groups.reduce((count, { lines }) => count + lines.length, 0),
  );
  return {
    subject,
    text: textBody(groups, links),
    html: htmlBody(subject, groups, links),
    headers: {
      "List-Unsubscribe": `<${links.oneClickUnsubscribe.href}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}
