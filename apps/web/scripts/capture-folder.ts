import {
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

function entriesOf(folder: string): string[] | null {
  try {
    return readdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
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

function listedIn(manifest: string): string[] {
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
  const owned = captureFiles([...files], "The capture run");
  const entries = entriesOf(folder);
  if (entries === null) {
    mkdirSync(folder, { recursive: true });
  } else if (entries.length > 0) {
    const manifest = join(folder, manifestName);
    if (!entries.includes(manifestName)) {
      throw new Error(
        `${folder} is neither empty nor a folder an earlier capture wrote, since it holds no ${manifestName}. Set RESOLAY_CAPTURES_DIR to a new or empty folder.`,
      );
    }
    for (const file of listedIn(manifest)) {
      rmSync(join(folder, file), { force: true });
    }
  }
  writeFileSync(
    join(folder, manifestName),
    `${JSON.stringify({ files: owned }, null, 2)}\n`,
  );
}
