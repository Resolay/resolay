import { statSync } from "node:fs";
import { basename } from "node:path";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { balanceShards } from "./scripts/balance-shards.ts";
import "./scripts/clean-run-direct.ts";

const serverSeconds = new Map([
  ["github-reader.test.ts", 62],
  ["mcp.test.ts", 18],
  ["migrations.test.ts", 30],
  ["rehearsal-smoke.test.ts", 55],
  ["role-recheck-writes.test.ts", 106],
  ["task-departures.test.ts", 39],
  ["task-graph-concurrency.test.ts", 43],
  ["task-model.test.ts", 32],
  ["team-purge.test.ts", 34],
]);
const checkTwoExtraWorkerSeconds = 240;

class DurationSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    const ordered = files.toSorted((a, b) =>
      a.moduleId.localeCompare(b.moduleId),
    );
    const initialLoad = Array.from({ length: count }, (_, lane) =>
      count === 3 && lane === 1 ? checkTwoExtraWorkerSeconds : 0,
    );
    const lanes = balanceShards(
      ordered,
      (file) =>
        file.project.name === "@resolay/server"
          ? (serverSeconds.get(basename(file.moduleId)) ??
            Math.max(1, statSync(file.moduleId).size * 0.00055))
          : 1,
      initialLoad,
    );
    return lanes[index - 1] ?? [];
  }
}

export default defineConfig({
  test: {
    projects: ["scripts", "packages/*", "apps/*"],
    sequence: { sequencer: DurationSequencer },
  },
});
