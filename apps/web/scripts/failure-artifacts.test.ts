import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { passphrases } from "../e2e/passphrases.ts";
import {
  keyMaterial,
  keyMaterialIn,
  withoutKeyMaterial,
  zipEntries,
} from "./failure-artifacts.ts";

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "failure-artifacts-"));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function header(size: number, fill: (bytes: Buffer) => void): Buffer {
  const bytes = Buffer.alloc(size);
  fill(bytes);
  return bytes;
}

function zipOf(files: Record<string, string>, method: 0 | 8 = 8): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const packed = method === 8 ? deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name);
    const crc = crc32(data);
    const local = header(30, (bytes) => {
      bytes.writeUInt32LE(0x04034b50, 0);
      bytes.writeUInt16LE(20, 4);
      bytes.writeUInt16LE(0x0808, 6);
      bytes.writeUInt16LE(method, 8);
      bytes.writeUInt16LE(nameBytes.length, 26);
    });
    const descriptor = header(16, (bytes) => {
      bytes.writeUInt32LE(0x08074b50, 0);
      bytes.writeUInt32LE(crc, 4);
      bytes.writeUInt32LE(packed.length, 8);
      bytes.writeUInt32LE(data.length, 12);
    });
    central.push(
      header(46, (bytes) => {
        bytes.writeUInt32LE(0x02014b50, 0);
        bytes.writeUInt16LE(20, 4);
        bytes.writeUInt16LE(20, 6);
        bytes.writeUInt16LE(0x0808, 8);
        bytes.writeUInt16LE(method, 10);
        bytes.writeUInt32LE(crc, 16);
        bytes.writeUInt32LE(packed.length, 20);
        bytes.writeUInt32LE(data.length, 24);
        bytes.writeUInt16LE(nameBytes.length, 28);
        bytes.writeUInt32LE(offset, 42);
      }),
      nameBytes,
    );
    parts.push(local, nameBytes, packed, descriptor);
    offset += local.length + nameBytes.length + packed.length + 16;
  }
  const directory = Buffer.concat(central);
  const end = header(22, (bytes) => {
    bytes.writeUInt32LE(0x06054b50, 0);
    bytes.writeUInt16LE(Object.keys(files).length, 8);
    bytes.writeUInt16LE(Object.keys(files).length, 10);
    bytes.writeUInt32LE(directory.length, 12);
    bytes.writeUInt32LE(offset, 16);
  });
  return Buffer.concat([...parts, directory, end]);
}

function put(file: string, content: string | Buffer): string {
  const path = join(scratch, file);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  return path;
}

const samples = [
  ["a personal API key or its prefix", "Revoke rsp_A1b2C3d4"],
  [
    "an agent access token or its prefix",
    '{"access_token":"rso_0123456789abcdefABCDEF0123456789abcdefABCDE"}',
  ],
  ["an agent client secret", "secret rss_Zz9Yy8Xx7Ww6"],
  [
    "a webhook signing secret",
    "whsec_3q2+7wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  ],
  [
    "a single sign-on client secret",
    '{"issuer":"https://id.example.test","clientSecret":"added-client-secret"}',
  ],
  [
    "an authenticator setup key",
    "otpauth://totp/Resolay:ada%40example.test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
  ],
  ["an authenticator setup key", "GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ"],
  [
    "an authenticator setup key",
    '{"secret":"GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"}',
  ],
  ["recovery codes", '{"recoveryCodes":["abcdefghij","klmnopqrst"]}'],
  [
    "an invite, sign-in or setup link",
    "https://resolay.example.test/invite#token=Q2xhc3NpY2FsbHkgcmFuZG9t",
  ],
  [
    "an invite, sign-in or setup link",
    "/email-unsubscribe?token=0190f0a4-5b1c-7cc2.c2lnbmF0dXJl",
  ],
  ["a seeded test passphrase", `{"password":"${passphrases.admin}"}`],
  [
    "a seeded test passphrase",
    `password=${passphrases.viewer.replaceAll(" ", "+")}`,
  ],
  [
    "a seeded test passphrase",
    `password=${encodeURIComponent(passphrases.reader)}`,
  ],
] as const;

describe("the failure artifact check", () => {
  test("finds each kind of key material in a plain file, named by its kind and never quoted", () => {
    for (const [index, [kind, text]] of samples.entries()) {
      const file = put(`sample-${index}/page.txt`, `before ${text} after`);
      const findings = keyMaterialIn([file]);
      expect(
        JSON.stringify(findings).includes(text),
        `${kind}, sample ${index} is quoted`,
      ).toBe(false);
      expect(findings, `${kind}, sample ${index}`).toEqual([{ file, kind }]);
    }
  });

  test("finds key material inside a trace archive, deflated or stored, and names the entry", () => {
    const deflated = put(
      "test-results/a-failing-test/trace.zip",
      zipOf({
        "trace.trace": '{"type":"before","method":"click"}',
        "resources/request.json": '{"secret":"rsp_A1b2C3d4E5f6G7h8"}',
      }),
    );
    const stored = put(
      "test-results/another-test/trace.zip",
      zipOf({ "trace.network": `${passphrases.member}` }, 0),
    );
    expect(keyMaterialIn([join(scratch, "test-results")])).toEqual([
      {
        file: `${deflated}: resources/request.json`,
        kind: "a personal API key or its prefix",
      },
      {
        file: `${stored}: trace.network`,
        kind: "a seeded test passphrase",
      },
    ]);
  });

  test("reads back every entry of an archive it is given", () => {
    const files = {
      "trace.trace": "one",
      "resources/b.txt": "two".repeat(500),
    };
    for (const method of [0, 8] as const) {
      expect(
        zipEntries(zipOf(files, method)).map(({ name, data }) => [
          name,
          data.toString(),
        ]),
      ).toEqual(Object.entries(files));
    }
  });

  test("fails an archive it cannot read instead of passing it", () => {
    const broken = put("test-results/broken/trace.zip", "not an archive");
    const truncated = put(
      "test-results/truncated/trace.zip",
      zipOf({ "trace.trace": "x".repeat(2000) }).subarray(40),
    );
    expect(keyMaterialIn([join(scratch, "test-results")])).toEqual([
      {
        file: broken,
        kind: "an archive this check cannot read: no end of central directory",
      },
      {
        file: truncated,
        kind: expect.stringMatching(/^an archive this check cannot read: /),
      },
    ]);
  });

  test("passes test sources and pages that only describe the shapes, and a folder that is not there", () => {
    put(
      "test-results/clean/trace.zip",
      zipOf({
        "resources/src.txt": [
          "expect(/^rsp_\\w+$/.test(secret)).toBe(true);",
          "const revokeButtons = { name: /^Revoke rso_/ };",
          "await expect(status).toContainText(/whsec_\\S+/);",
          "const prefixShape = /^rs[po]_[0-9A-Za-z]{8}…$/;",
          "/^[A-Z2-7]{4}( [A-Z2-7]{4}){7}$/.test(setupKey)",
          '<div class="flex items-start gap-3">Copy the client secret now.</div>',
          "/invite#token=",
          '{"clientSecret":""}',
          'description:"The `otpauth://totp/` URI of the secret"',
          "correct horse",
        ].join("\n"),
      }),
    );
    put("test-results/.last-run.json", '{"status":"failed"}');
    expect(keyMaterialIn([join(scratch, "test-results")])).toEqual([]);
    expect(keyMaterialIn([join(scratch, "missing")])).toEqual([]);
  });

  test("a label loses each kind of key material to the name of its kind, a whole key with it, before it is cut to its length", () => {
    for (const [kind, text] of samples) {
      const label = withoutKeyMaterial(`Revoke ${text} now`, 500);
      expect(label.includes(`[${kind}]`), kind).toBe(true);
      expect(
        keyMaterial
          .filter(({ pattern }) => pattern.test(label))
          .map((each) => each.kind),
        kind,
      ).toEqual([]);
    }
    expect(withoutKeyMaterial("Revoke rsp_A1b2C3d4E5f6G7h8I9j0K1l2 now")).toBe(
      "Revoke [a personal API key or its prefix] now",
    );
    expect(withoutKeyMaterial(`${"x".repeat(50)} rsp_A1b2C3d4`)).toBe(
      `${"x".repeat(50)} [a perso…`,
    );
    expect(withoutKeyMaterial("y".repeat(100))).toBe(`${"y".repeat(59)}…`);
    expect(withoutKeyMaterial("Create task")).toBe("Create task");
  });

  test("passes a file the built app already publishes, such as its bundle with example keys, and fails the same file once it holds more", () => {
    const bundle =
      "prefix:I().openapi({example:`rsp_3xK9vQ2m`}),secret:I().openapi({example:`rss_5bT8kR1yWq3mZ7xC9vN2pL6hJ4dF0sG8aE1uY3iO5tK`})";
    const published = put("dist/assets/index.js", bundle);
    const trace = put(
      "test-results/a-test/trace.zip",
      zipOf({
        "resources/0f17ab6a.js": bundle,
        "resources/1a2b3c4d.js": `${bundle};`,
      }),
    );
    expect(keyMaterialIn([trace], [join(scratch, "dist")])).toEqual([
      {
        file: `${trace}: resources/1a2b3c4d.js`,
        kind: "a personal API key or its prefix",
      },
      {
        file: `${trace}: resources/1a2b3c4d.js`,
        kind: "an agent client secret",
      },
    ]);
    expect(keyMaterialIn([published])).toHaveLength(2);
  });

  test("run as a command, fails for files that hold a seeded passphrase, names the file and the kind without quoting it, and passes them once they are published or clean", () => {
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL("failure-artifacts.ts", import.meta.url)),
          ...args,
        ],
        { encoding: "utf8" },
      );
    const results = join(scratch, "test-results");
    const page = put("test-results/a-test/page.txt", passphrases.admin);
    const refused = run(results);
    expect(refused.status).toBe(1);
    expect(
      (refused.stdout + refused.stderr).includes(passphrases.admin),
      "the output quotes the passphrase",
    ).toBe(false);
    expect(
      refused.stderr.includes(`${page} holds a seeded test passphrase`),
      "the output names the file and the kind",
    ).toBe(true);
    const dist = join(scratch, "dist");
    put("dist/page.txt", passphrases.admin);
    expect(run("--public", dist, results).status).toBe(0);
    put("test-results/a-test/page.txt", "Create task");
    expect(run(results).status).toBe(0);
  });
});
