import { JsonReporter, type TestCase } from "vitest/node";
export default class extends JsonReporter {
  onTestCaseResult(test: TestCase) {
    Object.assign(test.meta(), { timeout: test.options.timeout });
  }
}
