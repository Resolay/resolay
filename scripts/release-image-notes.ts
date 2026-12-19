const imageHeading = /^## Image[ \t]*\r?$/m;
const digestPattern = /^sha256:[0-9a-f]{64}$/;

export function releaseNotes(body: string) {
  const [notes = ""] = body.split(imageHeading, 1);
  return notes.trimEnd();
}

export function releaseImageDigest(body: string, image: string) {
  const [, section] = body.split(imageHeading, 2);
  if (section === undefined) return "";

  const [reference = ""] = section.trimStart().split(/\r?\n/, 1);
  const prefix = `${image}@`;
  const digest = reference.slice(prefix.length);
  if (!reference.startsWith(prefix) || !digestPattern.test(digest)) {
    throw new Error(`The release has an invalid image reference for ${image}`);
  }
  return digest;
}

export function withReleaseImage(body: string, image: string, digest: string) {
  if (!digestPattern.test(digest))
    throw new Error(`Invalid digest for ${image}`);
  const notes = releaseNotes(body);
  const prefix = notes ? `${notes}\n\n` : "";
  return `${prefix}## Image\n\n    ${image}@${digest}\n`;
}
