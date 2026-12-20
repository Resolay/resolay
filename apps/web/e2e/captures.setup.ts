import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { capturesDir } from "./acceptance/index-page.ts";
import { expect, test as setup } from "./test.ts";

function earlierCaptures(): string[] {
  return readdirSync(capturesDir, { recursive: true, encoding: "utf8" }).filter(
    (path) => path === "index.html" || path.endsWith(".png"),
  );
}

setup(
  "the captures folder holds no index or screenshot from an earlier run",
  () => {
    mkdirSync(capturesDir, { recursive: true });
    for (const path of earlierCaptures()) rmSync(join(capturesDir, path));
    expect(earlierCaptures()).toEqual([]);
  },
);
