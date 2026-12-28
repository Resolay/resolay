import type { Reporter } from "@playwright/test/reporter";

type Plan = Parameters<NonNullable<Reporter["preprocess"]>>[0];

export default class Shard implements Reporter {
  async preprocess({ config: { shard }, suite, testRun }: Plan) {
    if (!shard || !process.env.E2E_PART) return;
    testRun.skipSharding();
    for (const project of suite.suites) {
      if (project.title === "workspace setup") continue;
      for (const [index, test] of project.allTests().entries()) {
        const offset = index % (2 * shard.total);
        const group =
          project.title === "first run"
            ? 0
            : Math.min(offset, 2 * shard.total - 1 - offset);
        if (group !== shard.current - 1) testRun.exclude(test);
      }
    }
  }
}
