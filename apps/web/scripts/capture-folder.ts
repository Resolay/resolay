import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

export const manifestName = "captures-manifest.json";

const captureFile = /^(?:index\.html|[a-z0-9-]+\/[a-z0-9-]+\.png)$/;

export function capturesFolder(appFolder: string, setting = ""): string {
  return resolve(appFolder, setting || "captures");
}

function onDisk(root: string, file: string): boolean {
  const parts = file.split("/");
  for (let depth = 1; depth <= parts.length; depth++) {
    const path = join(root, ...parts.slice(0, depth));
    let entry: Stats;
    try {
      entry = lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    const last = depth === parts.length;
    if (entry.isSymbolicLink()) {
      throw new Error(
        `${path} is a symbolic link, and the capture run neither deletes nor writes through one. Remove it, or set RESOLAY_CAPTURES_DIR to a new or empty folder.`,
      );
    }
    if (last ? !entry.isFile() : !entry.isDirectory()) {
      throw new Error(
        `${path} is not a ${last ? "file" : "folder"}, so the capture run cannot use it. Remove it, or set RESOLAY_CAPTURES_DIR to a new or empty folder.`,
      );
    }
  }
  return true;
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

function manifestIn(root: string): string[] | null {
  if (!onDisk(root, manifestName)) return null;
  const manifest = join(root, manifestName);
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
  const root = realpathSync(folder);
  const earlier = manifestIn(root);
  if (earlier === null && readdirSync(root).length > 0) {
    throw new Error(
      `${root} is neither empty nor a folder an earlier capture wrote, since it holds no ${manifestName}. Set RESOLAY_CAPTURES_DIR to a new or empty folder.`,
    );
  }
  const listed = new Set(earlier);
  const present = [...new Set([...listed, ...wanted])].filter((file) =>
    onDisk(root, file),
  );
  const foreign = present.filter((file) => !listed.has(file));
  if (foreign.length > 0) {
    throw new Error(
      `${root} holds ${foreign.join(", ")}, which this run would write and its ${manifestName} does not list. Move ${foreign.length === 1 ? "it" : "them"} out of the folder, or set RESOLAY_CAPTURES_DIR to a new or empty folder.`,
    );
  }
  for (const file of present) rmSync(join(root, file));
  writeFileSync(
    join(root, manifestName),
    `${JSON.stringify({ files: wanted }, null, 2)}\n`,
  );
}
