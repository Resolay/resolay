const imageHeading = /^## Image[ \t]*\r?$/m;
const digestPattern = /^sha256:[0-9a-f]{64}$/;

export function releaseNotes(body: string) {
  const [notes = ""] = body.split(imageHeading, 1);
  return notes.trimEnd();
}

export function withReleaseImage(body: string, image: string, digest: string) {
  if (!digestPattern.test(digest))
    throw new Error(`Invalid digest for ${image}`);
  const notes = releaseNotes(body);
  const prefix = notes ? `${notes}\n\n` : "";
  return `${prefix}## Image\n\n    ${image}@${digest}\n`;
}
