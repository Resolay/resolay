import { basename } from "node:path";
import type { Reporter, TestCase, TestResult } from "@playwright/test/reporter";
import { balanceShards } from "../../../scripts/balance-shards.ts";

type Plan = Parameters<NonNullable<Reporter["preprocess"]>>[0];

const firstRunSeconds = 8;
const secondsPerCase = new Map([
  ["fast-lists.spec.ts", 19.9],
  ["github.spec.ts", 5.8],
  ["inbox.spec.ts", 1.7],
  ["project-updates.spec.ts", 6],
  ["quick-keys.spec.ts", 9.6],
  ["team-recovery.spec.ts", 3.3],
]);

export default class Shard implements Reporter {
  private ran = false;

  onTestEnd(test: TestCase, result: TestResult) {
    if (test.location.file.endsWith(".spec.ts") && result.status !== "skipped")
      this.ran = true;
  }

  async onEnd() {
    if (
      process.env.E2E_DELAY_FILES &&
      process.env.E2E_DELAY_SEED &&
      !this.ran
    ) {
      console.error("No changed browser tests ran.");
      return { status: "failed" as const };
    }
    return undefined;
  }

  async preprocess({ config: { shard }, suite, testRun }: Plan) {
    if (!shard || !process.env.E2E_PART) return;
    testRun.skipSharding();
    for (const project of suite.suites) {
      if (project.title === "workspace setup") continue;
      const tests = project.allTests();
      if (project.title === "workspace") {
        const loads = Array.from({ length: shard.total }, () => 0);
        loads[0] = firstRunSeconds;
        const lanes = balanceShards(
          tests,
          (test) => secondsPerCase.get(basename(test.location.file)) ?? 2.3,
          loads,
        );
        const selected = new Set(lanes[shard.current - 1]);
        for (const test of tests)
          if (!selected.has(test)) testRun.exclude(test);
        continue;
      }
      for (const [index, test] of tests.entries()) {
        const group = project.title === "first run" ? 0 : index;
        if (group % shard.total !== shard.current - 1) testRun.exclude(test);
      }
    }
  }
}
