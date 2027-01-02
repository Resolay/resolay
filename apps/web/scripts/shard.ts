import { basename } from "node:path";
import type { Reporter, TestCase, TestResult } from "@playwright/test/reporter";
import { balanceShards } from "../../../scripts/balance-shards.ts";

type Plan = Parameters<NonNullable<Reporter["preprocess"]>>[0];

const firstRunSeconds = 10;
const secondsPerCase = new Map([
  ["agent-work.spec.ts", 4.5],
  ["fast-lists.spec.ts", 17.7],
  ["github.spec.ts", 5.9],
  ["inbox.spec.ts", 1.7],
  ["markdown.spec.ts", 3.3],
  ["project-updates.spec.ts", 5.8],
  ["quick-keys.spec.ts", 10.2],
  ["sidebar-views.spec.ts", 5.3],
  ["task-views.spec.ts", 3.3],
  ["team-recovery.spec.ts", 3.4],
  ["timeline.spec.ts", 3.7],
  ["workspace-views.spec.ts", 12.6],
]);

export default class Shard implements Reporter {
  private selected: TestCase[] = [];
  private skipped: string[] = [];
  listed = process.argv.some((argument) => argument.startsWith("--test-list="));

  onTestEnd(
    { title }: Pick<TestCase, "title">,
    { status }: Pick<TestResult, "status">,
  ) {
    if (this.listed && status === "skipped") this.skipped.push(title);
  }

  async onEnd() {
    if (this.skipped.length) {
      console.error(
        `Listed browser tests were skipped: ${this.skipped.join("; ")}`,
      );
      return { status: "failed" as const };
    }
    if (
      this.selected.length &&
      this.selected.every((test) => test.outcome() === "skipped")
    ) {
      console.error("No changed browser tests ran.");
      return { status: "failed" as const };
    }
    return undefined;
  }

  async preprocess({ config: { shard }, suite, testRun }: Plan) {
    const { E2E_DELAY_LINES, E2E_DELAY_SEED } = process.env;
    if (E2E_DELAY_LINES && E2E_DELAY_SEED) {
      const ranges: [string, number, number][] = JSON.parse(E2E_DELAY_LINES);
      const files = Map.groupBy(suite.allTests(), (test) => test.location.file);
      for (const [file, tests] of files) {
        if (!file.endsWith(".spec.ts")) continue;
        const changes = ranges.filter(([path]) => file.endsWith(`/${path}`));
        const lines = tests.map((t) => t.location.line).sort((a, b) => a - b);
        for (const test of tests) {
          const { line } = test.location;
          const next = lines.find((start) => start > line) ?? Infinity;
          if (changes.some(([, start, end]) => start < next && end >= line))
            this.selected.push(test);
          else testRun.exclude(test);
        }
      }
      if (!this.selected.length) console.log("No browser tests changed.");
      return;
    }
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
          (test) => secondsPerCase.get(basename(test.location.file)) ?? 2.2,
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
