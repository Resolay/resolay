import { statSync } from "node:fs";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import "./scripts/clean-run-direct.ts";

class SizeSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    return files
      .map((file) => ({ file, size: statSync(file.moduleId).size }))
      .sort(
        (a, b) =>
          b.size - a.size || a.file.moduleId.localeCompare(b.file.moduleId),
      )
      .filter((_, position) => position % count === index - 1)
      .map(({ file }) => file);
  }
}

export default defineConfig({
  resolve: { conditions: ["@resolay/source"] },
  ssr: { resolve: { conditions: ["@resolay/source"] } },
  test: {
    projects: [
      { root: "scripts", test: { name: "scripts" } },
      "packages/*",
      "apps/*",
    ],
    sequence: { sequencer: SizeSequencer },
  },
});
