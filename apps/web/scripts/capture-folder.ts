import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

export const manifestName = "captures-manifest.json";

const captureFile = /^(?:index\.html|[a-z0-9-]+\/[a-z0-9-]+\.png)$/;

export function capturesFolder(appFolder: string, setting = ""): string {
  return resolve(appFolder, setting || "captures");
}

function onDisk(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function captureFiles(files: unknown, source: string): string[] {
  if (
    !Array.isArray(files) ||
    !files.every((file) => typeof file === "string" && captureFile.test(file))
  ) {
    throw new Error(
      `${source} must list only index.html and <screen>/<variant>.png paths.`,
    );
  }
  return files;
}

function manifestIn(folder: string): string[] | null {
  const manifest = join(folder, manifestName);
  if (!onDisk(manifest)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifest, "utf8"));
  } catch {
    throw new Error(`${manifest} is not a manifest an earlier capture wrote.`);
  }
  return captureFiles(
    (parsed as { files?: unknown } | null)?.files,
    `The files of ${manifest}`,
  );
}

export function claimCapturesFolder(
  folder: string,
  files: readonly string[],
): void {
  const wanted = captureFiles([...files], "The capture run");
  mkdirSync(folder, { recursive: true });
  const earlier = manifestIn(folder);
  if (earlier === null && readdirSync(folder).length > 0) {
    throw new Error(
      `${folder} is neither empty nor a folder an earlier capture wrote, since it holds no ${manifestName}. Set RESOLAY_CAPTURES_DIR to a new or empty folder.`,
    );
  }
  const listed = new Set(earlier);
  const present = [...new Set([...listed, ...wanted])].filter((file) =>
    onDisk(join(folder, file)),
  );
  const foreign = present.filter((file) => !listed.has(file));
  if (foreign.length > 0) {
    throw new Error(
      `${folder} holds ${foreign.join(", ")}, which this run would write and its ${manifestName} does not list. Move ${foreign.length === 1 ? "it" : "them"} out of the folder, or set RESOLAY_CAPTURES_DIR to a new or empty folder.`,
    );
  }
  for (const file of present) rmSync(join(folder, file));
  writeFileSync(
    join(folder, manifestName),
    `${JSON.stringify({ files: wanted }, null, 2)}\n`,
  );
}
