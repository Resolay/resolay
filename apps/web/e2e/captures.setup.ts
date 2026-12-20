import { existsSync } from "node:fs";
import { join } from "node:path";
import { claimCapturesFolder } from "../scripts/capture-folder.ts";
import { capturePath, capturesDir } from "./acceptance/index-page.ts";
import { appliesTo, screens, variants } from "./acceptance/screens.ts";
import { expect, test as setup } from "./test.ts";

const thisRun = [
  "index.html",
  ...variants.flatMap((variant) =>
    screens
      .filter((screen) => appliesTo(screen, variant))
      .map((screen) => capturePath(screen, variant)),
  ),
];

setup(
  "the captures folder is new, empty or an earlier capture's, and holds no index or screenshot from an earlier run",
  () => {
    claimCapturesFolder(capturesDir, thisRun);
    expect(
      thisRun.filter((path) => existsSync(join(capturesDir, path))),
    ).toEqual([]);
  },
);
