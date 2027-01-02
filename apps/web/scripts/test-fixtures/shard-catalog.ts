import assert from "node:assert/strict";
import type { Reporter, TestCase } from "@playwright/test/reporter";
import Shard, { caseLine } from "../shard.ts";

type Plan = Parameters<NonNullable<Reporter["preprocess"]>>[0];

export default class Catalog implements Reporter {
  async preprocess({ config, suite, testRun }: Plan) {
    const describe = (test: TestCase) => ({
      id: test.id,
      line: caseLine(test),
      project: test.parent.project()?.name,
    });
    const catalog = suite.allTests().map(describe);
    const lanes = [];
    const total = config.shard?.total ?? 1;
    const reporter = new Shard();
    for (let current = 1; current <= total; current++) {
      const excluded = new Set<TestCase>();
      let skipped = false;
      await reporter.preprocess({
        config: { ...config, shard: { current, total } },
        suite,
        testRun: {
          mode: (group) => testRun.mode(group),
          exclude: (entry) => {
            const tests = "allTests" in entry ? entry.allTests() : [entry];
            for (const test of tests) excluded.add(test);
          },
          skipSharding: () => {
            skipped = true;
          },
          fail: () => assert.fail("Unexpected fail"),
          fixme: () => assert.fail("Unexpected fixme"),
          skip: () => assert.fail("Unexpected skip"),
        },
      });
      assert.ok(skipped, "The reporter must select the lane");
      lanes.push(
        suite
          .allTests()
          .filter((test) => !excluded.has(test))
          .map(describe),
      );
    }
    console.log(
      JSON.stringify({ catalog, lanes, end: await reporter.onEnd() }),
    );
  }
}
