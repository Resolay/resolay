import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  capturesFolder,
  claimCapturesFolder,
  manifestName,
} from "./capture-folder.ts";

const appFolder = fileURLToPath(new URL("..", import.meta.url));

const thisRun = ["index.html", "sign-in/desktop-light.png"];

let scratch: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "capture-folder-")));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function put(folder: string, file: string, text: string) {
  mkdirSync(dirname(join(folder, file)), { recursive: true });
  writeFileSync(join(folder, file), text);
}

function filesIn(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((path) => path.includes("."))
    .sort();
}

function manifestOf(folder: string): unknown {
  return JSON.parse(readFileSync(join(folder, manifestName), "utf8"));
}

function contentsOf(folder: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(folder, { recursive: true, encoding: "utf8" })
      .sort()
      .map((path) => {
        const full = join(folder, path);
        const entry = lstatSync(full);
        if (entry.isSymbolicLink())
          return [path, `link to ${readlinkSync(full)}`];
        if (entry.isDirectory()) return [path, "folder"];
        return [path, readFileSync(full, "base64")];
      }),
  );
}

describe("claiming the captures folder", () => {
  test("refuses a folder with someone else's screenshot and index, names it, and leaves both as they were", () => {
    const foreign = join(scratch, "exports");
    put(foreign, "index.html", "<p>my page</p>");
    put(foreign, "holiday/beach.png", "my picture");
    expect(() => claimCapturesFolder(foreign, thisRun)).toThrow(
      `${foreign} is neither empty nor a folder an earlier capture wrote`,
    );
    expect(filesIn(foreign)).toEqual(["holiday/beach.png", "index.html"]);
    expect(readFileSync(join(foreign, "index.html"), "utf8")).toBe(
      "<p>my page</p>",
    );
    expect(readFileSync(join(foreign, "holiday/beach.png"), "utf8")).toBe(
      "my picture",
    );
  });

  test("refuses the app folder itself, as RESOLAY_CAPTURES_DIR=. names it, without deleting anything there", () => {
    const folder = capturesFolder(appFolder, ".");
    expect(folder).toBe(capturesFolder(appFolder, appFolder));
    const before = readdirSync(folder).sort();
    expect(before).toEqual(expect.arrayContaining(["index.html", "public"]));
    expect(() => claimCapturesFolder(folder, thisRun)).toThrow(
      "Set RESOLAY_CAPTURES_DIR to a new or empty folder",
    );
    expect(readdirSync(folder).sort()).toEqual(before);
    expect(existsSync(join(folder, manifestName))).toBe(false);
  });

  test("in a folder an earlier capture wrote, deletes exactly the files its manifest lists and lists this run's files", () => {
    const earlier = join(scratch, "captures");
    put(earlier, "index.html", "earlier index");
    put(earlier, "sign-in/desktop-light.png", "earlier capture");
    put(earlier, "inbox/narrow-dark.png", "earlier capture");
    put(earlier, "inbox/notes.png", "added by hand");
    put(earlier, "readme.txt", "added by hand");
    writeFileSync(
      join(earlier, manifestName),
      JSON.stringify({
        files: [
          "index.html",
          "sign-in/desktop-light.png",
          "inbox/narrow-dark.png",
        ],
      }),
    );
    claimCapturesFolder(earlier, thisRun);
    expect(filesIn(earlier)).toEqual([
      manifestName,
      "inbox/notes.png",
      "readme.txt",
    ]);
    expect(manifestOf(earlier)).toEqual({ files: thisRun });
  });

  test("refuses, on every attempt, a folder an earlier capture wrote that holds a file this run would write and the manifest does not list, and leaves the folder and its manifest byte for byte as they were", () => {
    const earlier = join(scratch, "captures");
    put(earlier, "index.html", "earlier index");
    put(earlier, "sign-in/desktop-light.png", "earlier capture");
    put(earlier, "inbox/desktop-light.png", "a reference screenshot");
    writeFileSync(
      join(earlier, manifestName),
      JSON.stringify({ files: ["index.html", "sign-in/desktop-light.png"] }),
    );
    const before = contentsOf(earlier);
    for (const attempt of ["first", "second"]) {
      expect(
        () =>
          claimCapturesFolder(earlier, [...thisRun, "inbox/desktop-light.png"]),
        `the ${attempt} attempt`,
      ).toThrow(
        `${earlier} holds inbox/desktop-light.png, which this run would write`,
      );
      expect(contentsOf(earlier), `after the ${attempt} attempt`).toEqual(
        before,
      );
      expect(manifestOf(earlier)).toEqual({
        files: ["index.html", "sign-in/desktop-light.png"],
      });
    }
  });

  test("refuses a screen folder that is a symbolic link out of the captures folder, whether a manifest lists the screenshot in it or not, and leaves the linked screenshot", () => {
    const reference = join(scratch, "reference");
    put(reference, "desktop-light.png", "a reference screenshot");
    const cases = [
      {
        name: "listed",
        manifest: { files: ["index.html", "inbox/desktop-light.png"] },
        run: thisRun,
      },
      {
        name: "unlisted",
        manifest: { files: ["index.html"] },
        run: [...thisRun, "inbox/desktop-light.png"],
      },
      {
        name: "unmarked",
        manifest: null,
        run: [...thisRun, "inbox/desktop-light.png"],
      },
    ];
    for (const { name, manifest, run } of cases) {
      const folder = join(scratch, name);
      put(folder, "index.html", "earlier index");
      symlinkSync(reference, join(folder, "inbox"));
      if (manifest !== null) {
        writeFileSync(join(folder, manifestName), JSON.stringify(manifest));
      }
      const before = contentsOf(folder);
      expect(() => claimCapturesFolder(folder, run), name).toThrow(
        manifest === null
          ? `${folder} is neither empty nor a folder an earlier capture wrote`
          : `${join(folder, "inbox")} is a symbolic link`,
      );
      expect(contentsOf(folder), name).toEqual(before);
      expect(contentsOf(reference), name).toEqual({
        "desktop-light.png": Buffer.from("a reference screenshot").toString(
          "base64",
        ),
      });
    }
  });

  test("refuses a manifest that is a symbolic link, and leaves the file it points to", () => {
    const elsewhere = join(scratch, "elsewhere.json");
    const listing = JSON.stringify({ files: ["index.html"] });
    writeFileSync(elsewhere, listing);
    const folder = join(scratch, "captures");
    put(folder, "index.html", "earlier index");
    symlinkSync(elsewhere, join(folder, manifestName));
    const before = contentsOf(folder);
    expect(() => claimCapturesFolder(folder, thisRun)).toThrow(
      `${join(folder, manifestName)} is a symbolic link`,
    );
    expect(contentsOf(folder)).toEqual(before);
    expect(readFileSync(elsewhere, "utf8")).toBe(listing);
  });

  test("takes a captures folder that is itself a symbolic link as the folder it points to, claims it when an earlier capture wrote it and refuses it otherwise", () => {
    const earlier = join(scratch, "earlier");
    put(earlier, "index.html", "earlier index");
    put(earlier, "sign-in/desktop-light.png", "earlier capture");
    put(earlier, "notes.txt", "added by hand");
    writeFileSync(
      join(earlier, manifestName),
      JSON.stringify({ files: ["index.html", "sign-in/desktop-light.png"] }),
    );
    const latest = join(scratch, "latest");
    symlinkSync(earlier, latest);
    claimCapturesFolder(latest, thisRun);
    expect(readlinkSync(latest)).toBe(earlier);
    expect(filesIn(earlier)).toEqual([manifestName, "notes.txt"]);
    expect(manifestOf(earlier)).toEqual({ files: thisRun });

    const foreign = join(scratch, "exports");
    put(foreign, "index.html", "<p>my page</p>");
    const shortcut = join(scratch, "shortcut");
    symlinkSync(foreign, shortcut);
    expect(() => claimCapturesFolder(shortcut, thisRun)).toThrow(
      `${foreign} is neither empty nor a folder an earlier capture wrote`,
    );
    expect(contentsOf(foreign)).toEqual({
      "index.html": Buffer.from("<p>my page</p>").toString("base64"),
    });
  });

  test("refuses a manifest that lists a path outside the capture layout, and deletes nothing", () => {
    const tampered = join(scratch, "captures");
    put(tampered, "index.html", "earlier index");
    put(scratch, "outside.png", "not a capture");
    writeFileSync(
      join(tampered, manifestName),
      JSON.stringify({ files: ["index.html", "../outside.png"] }),
    );
    expect(() => claimCapturesFolder(tampered, thisRun)).toThrow(
      "must list only index.html and <screen>/<variant>.png paths",
    );
    expect(existsSync(join(tampered, "index.html"))).toBe(true);
    expect(existsSync(join(scratch, "outside.png"))).toBe(true);
  });

  test("accepts an empty folder and an absent one, and marks each as this run's", () => {
    const empty = join(scratch, "empty");
    mkdirSync(empty);
    const absent = join(scratch, "not", "yet");
    for (const folder of [empty, absent]) {
      claimCapturesFolder(folder, thisRun);
      expect(filesIn(folder)).toEqual([manifestName]);
      expect(manifestOf(folder)).toEqual({ files: thisRun });
    }
  });

  test("resolves the folder from apps/web, and to apps/web/captures when it is unset", () => {
    expect(capturesFolder(appFolder)).toBe(join(appFolder, "captures"));
    expect(capturesFolder(appFolder, "")).toBe(join(appFolder, "captures"));
    expect(capturesFolder(appFolder, "out/run")).toBe(
      join(appFolder, "out", "run"),
    );
    expect(capturesFolder(appFolder, scratch)).toBe(scratch);
  });
});
