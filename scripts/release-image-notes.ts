const imageHeading = /^## Image[ \t]*\r?$/m;
const imageBlockStart = "<!-- resolay-release-image:start -->";
const imageBlockEnd = "<!-- resolay-release-image:end -->";
const imageBlock = new RegExp(
  `^${imageBlockStart}\\r?\\n[\\s\\S]*?^${imageBlockEnd}(?=\\r?$)`,
  "m",
);
const digestPattern = /^sha256:[0-9a-f]{64}$/;

export function releaseNotes(body: string) {
  if (imageBlock.test(body)) return body.replace(imageBlock, "").trimEnd();
  const [notes = ""] = body.split(imageHeading, 1);
  return notes.trimEnd();
}

export function withReleaseImage(
  body: string,
  image: string,
  digest: string,
  verifySection: string,
) {
  if (!digestPattern.test(digest))
    throw new Error(`Invalid digest for ${image}`);
  const block = `${imageBlockStart}\n## Image\n\n    ${image}@${digest}\n\n${verifySection}\n${imageBlockEnd}`;
  if (imageBlock.test(body)) return body.replace(imageBlock, () => block);

  let separator = "";
  if (body && !/\r?\n\r?\n$/.test(body)) {
    separator = body.endsWith("\n") ? "\n" : "\n\n";
  }
  return `${body}${separator}${block}\n`;
}
