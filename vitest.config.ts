import { statSync } from "node:fs";
import { basename } from "node:path";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { balanceShards } from "./scripts/balance-shards.ts";
import "./scripts/clean-run-direct.ts";

const fileSeconds = new Map([
  ["api-check.test.ts", 21],
  ["audit-log.test.ts", 11],
  ["clean-run.test.ts", 26],
  ["database-connection-loss.test.ts", 24],
  ["email.test.ts", 79],
  ["github-reader.test.ts", 65],
  ["initiative-clients.test.ts", 34],
  ["mcp-http.test.ts", 61],
  ["mcp-resources.test.ts", 30],
  ["mcp.test.ts", 24],
  ["oauth-authorization.test.ts", 70],
  ["preflight.test.ts", 34],
  ["rehearsal-smoke.test.ts", 56],
  ["resolay-cli.test.ts", 164],
  ["role-recheck-writes.test.ts", 132],
  ["sharding.test.ts", 28],
  ["sso.test.ts", 50],
  ["sw.test.ts", 21],
  ["task-departures.test.ts", 45],
  ["task-graph-concurrency.test.ts", 53],
  ["task-model.test.ts", 41],
  ["task-since.test.ts", 36],
  ["team-lifecycle.test.ts", 45],
  ["team-purge.test.ts", 43],
  ["web-push.test.ts", 44],
]);
const checkTwoExtraWorkerSeconds = 240;

class DurationSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    const ordered = files.toSorted((a, b) =>
      a.moduleId.localeCompare(b.moduleId),
    );
    const initialLoad = Array.from({ length: count }, (_, lane) =>
      count === 2 && lane === 1 ? checkTwoExtraWorkerSeconds : 0,
    );
    const lanes = balanceShards(
      ordered,
      (file) =>
        fileSeconds.get(basename(file.moduleId)) ??
        (file.project.name === "@resolay/server"
          ? Math.max(1, statSync(file.moduleId).size * 0.00055)
          : 1),
      initialLoad,
    );
    return lanes[index - 1] ?? [];
  }
}

export default defineConfig({
  test: {
    projects: ["scripts", "packages/*", "apps/*"],
    sequence: { sequencer: DurationSequencer },
    tags: [
      { name: "full", description: "Runs only in the full checks." },
      {
        name: "migrations",
        description:
          "With full, also runs on a pull request that changes a migration.",
      },
    ],
  },
});
