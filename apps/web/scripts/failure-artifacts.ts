import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { inflateRawSync } from "node:zlib";
import { passphrases } from "../e2e/passphrases.ts";

type KeyMaterial = { kind: string; pattern: RegExp };

const seededPassphrases = [
  ...new Set(
    Object.values(passphrases).flatMap((passphrase) => [
      passphrase,
      encodeURIComponent(passphrase),
      passphrase.replaceAll(" ", "+"),
    ]),
  ),
];

export const keyMaterial: readonly KeyMaterial[] = [
  { kind: "a personal API key or its prefix", pattern: /rsp_[0-9A-Za-z]{8}/ },
  {
    kind: "an agent access token or its prefix",
    pattern: /rso_[0-9A-Za-z]{8}/,
  },
  { kind: "an agent client secret", pattern: /rss_[0-9A-Za-z]{8}/ },
  { kind: "a webhook signing secret", pattern: /whsec_[A-Za-z0-9+/]{16}/ },
  {
    kind: "a single sign-on client secret",
    pattern: /"clientSecret"\s*:\s*"[^"]+"/,
  },
  {
    kind: "an authenticator setup key",
    pattern:
      /otpauth:\/\/totp\/[^\s"?]*\?secret=|"secret"\s*:\s*"[A-Z2-7]{16,}"|\b[A-Z2-7]{4}(?: [A-Z2-7]{4}){7}\b/,
  },
  { kind: "recovery codes", pattern: /"recoveryCodes"\s*:\s*\[\s*"/ },
  {
    kind: "an invite, sign-in or setup link",
    pattern: /[#?&]token=[\w.%-]{16,}/,
  },
  {
    kind: "a seeded test passphrase",
    pattern: new RegExp(seededPassphrases.map(RegExp.escape).join("|")),
  },
];

export function withoutKeyMaterial(text: string, length = 60): string {
  const shown = keyMaterial.reduce(
    (each, { kind, pattern }) =>
      each.replace(new RegExp(`(?:${pattern.source})\\S*`, "g"), `[${kind}]`),
    text,
  );
  return shown.length > length ? `${shown.slice(0, length - 1)}…` : shown;
}

type Entry = { name: string; data: Buffer };

const signatures = {
  local: 0x04034b50,
  central: 0x02014b50,
  end: Buffer.from([0x50, 0x4b, 0x05, 0x06]),
};

export function zipEntries(zip: Buffer): Entry[] {
  const end = zip.lastIndexOf(signatures.end);
  if (end < 0) throw new Error("no end of central directory");
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  if (count === 0xffff || at === 0xffffffff) {
    throw new Error("a zip64 archive");
  }
  const entries: Entry[] = [];
  for (let index = 0; index < count; index++) {
    if (zip.readUInt32LE(at) !== signatures.central) {
      throw new Error("a broken central directory");
    }
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    if (zip.readUInt32LE(local) !== signatures.local) {
      throw new Error(`a broken local header for ${name}`);
    }
    const start =
      local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const stored = zip.subarray(start, start + size);
    if (method !== 0 && method !== 8) {
      throw new Error(`${name} packed with method ${method}`);
    }
    entries.push({
      name,
      data: method === 0 ? stored : inflateRawSync(stored),
    });
    at +=
      46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return entries;
}

export type Finding = { file: string; kind: string };

function digest(data: Buffer): string {
  return createHash("sha1").update(data).digest("hex");
}

function filesUnder(path: string): string[] {
  if (!existsSync(path)) return [];
  if (statSync(path).isFile()) return [path];
  return readdirSync(path, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

export function keyMaterialIn(
  paths: readonly string[],
  published: readonly string[] = [],
): Finding[] {
  const publicFiles = new Set(
    published.flatMap(filesUnder).map((file) => digest(readFileSync(file))),
  );
  const findingsIn = (file: string, data: Buffer): Finding[] => {
    if (publicFiles.has(digest(data))) return [];
    const text = data.toString("latin1");
    return keyMaterial
      .filter(({ pattern }) => pattern.test(text))
      .map(({ kind }) => ({ file, kind }));
  };
  return paths.flatMap(filesUnder).flatMap((file) => {
    const data = readFileSync(file);
    if (!file.endsWith(".zip")) return findingsIn(file, data);
    let entries: Entry[];
    try {
      entries = zipEntries(data);
    } catch (error) {
      return [
        {
          file,
          kind: `an archive this check cannot read: ${(error as Error).message}`,
        },
      ];
    }
    return entries.flatMap((entry) =>
      findingsIn(`${file}: ${entry.name}`, entry.data),
    );
  });
}

function main(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: { public: { type: "string", multiple: true, default: [] } },
    allowPositionals: true,
  });
  const findings = keyMaterialIn(positionals, values.public);
  for (const { file, kind } of findings) console.error(`${file} holds ${kind}`);
  if (findings.length > 0) {
    console.error(
      "These files may not be uploaded. The job log above names the failed tests.",
    );
    process.exitCode = 1;
  } else {
    console.log(`No key material in ${positionals.join(", ")}`);
  }
}

if (import.meta.main) main(process.argv.slice(2));
