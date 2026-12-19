import { describe, expect, test } from "vitest";
import {
  type ChecklistReport,
  notRunSteps,
  passedAndRestored,
  redactDeep,
  redactorOf,
  renderMarkdown,
  stepResultOf,
  worstOf,
} from "./authentik-checklist-report.ts";

const at = "2026-12-19T10:00:00.000Z";

describe("step results", () => {
  test("a step is as bad as its worst check: fail, then not run, then pass", () => {
    expect(worstOf(["pass", "pass"])).toBe("pass");
    expect(worstOf(["pass", "not-run"])).toBe("not-run");
    expect(worstOf(["not-run", "fail", "pass"])).toBe("fail");
  });

  test("the reason of a failed step is its first failed check", () => {
    const result = stepResultOf(
      2,
      [
        { name: "signed in", status: "pass", detail: "" },
        { name: "one identity", status: "fail", detail: "found 0" },
        { name: "restart count", status: "not-run", detail: "unset" },
        { name: "later", status: "fail", detail: "second" },
      ],
      at,
    );
    expect(result).toMatchObject({
      step: 2,
      title: "A member linked by verified email",
      status: "fail",
      reason: "one identity: found 0",
    });
  });

  test("a passed step has no reason", () => {
    expect(
      stepResultOf(1, [{ name: "a", status: "pass", detail: "x" }], at).reason,
    ).toBe("");
  });

  test("a step with no checks did not run", () => {
    expect(stepResultOf(5, [], at).status).toBe("not-run");
  });

  test("a failed preflight leaves all eight steps not run with its reason", () => {
    const steps = notRunSteps("Preflight failed: password sign-in is off", at);
    expect(steps.map((step) => [step.step, step.status, step.reason])).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8].map((step) => [
        step,
        "not-run",
        "Preflight failed: password sign-in is off",
      ]),
    );
  });
});

describe("renderMarkdown", () => {
  const report: ChecklistReport = {
    startedAt: at,
    finishedAt: at,
    instanceVersion: "0.2.0",
    emailTrust: "claim",
    resolayUrl: "https://resolay.example.test",
    preflight: { status: "pass", reason: "" },
    interruptedBy: null,
    steps: [
      stepResultOf(1, [{ name: "a", status: "pass", detail: "" }], at),
      stepResultOf(
        2,
        [{ name: "b", status: "fail", detail: "said | this\nand that" }],
        at,
      ),
    ],
    restored: [
      { what: "Password sign-in", outcome: "on, as before", ok: true },
    ],
  };

  test("a run whose steps all pass still fails when something was not restored", () => {
    const allPass: ChecklistReport = {
      ...report,
      steps: notRunSteps("", at).map((step) => ({ ...step, status: "pass" })),
    };
    expect(passedAndRestored(allPass)).toBe(true);
    const unrestored: ChecklistReport = {
      ...allPass,
      restored: [
        { what: "Password sign-in", outcome: "not restored: 503", ok: false },
      ],
    };
    expect(passedAndRestored(unrestored)).toBe(false);
    expect(renderMarkdown(unrestored)).toContain(
      "- NOT RESTORED. Password sign-in: not restored: 503",
    );
    expect(passedAndRestored(report)).toBe(false);
  });

  test("an interrupted run never succeeds, even when every step passed and everything was restored, and the report names the signal", () => {
    const interrupted: ChecklistReport = {
      ...report,
      interruptedBy: "SIGINT",
      steps: notRunSteps("", at).map((step) => ({ ...step, status: "pass" })),
    };
    expect(passedAndRestored(interrupted)).toBe(false);
    expect(renderMarkdown(interrupted)).toContain("- Interrupted by SIGINT");
  });

  test("renders the record table of the design doc and the restore list", () => {
    const markdown = renderMarkdown(report);
    expect(markdown).toContain(
      [
        "| Step | Date | Instance version | Result |",
        "| --- | --- | --- | --- |",
        "| 1 | 2026-12-19 | 0.2.0 | pass |",
        "| 2 | 2026-12-19 | 0.2.0 | fail: b: said \\| this and that |",
      ].join("\n"),
    );
    expect(markdown).toContain(
      "## Restored\n\n- Password sign-in: on, as before",
    );
  });
});

describe("redactorOf", () => {
  const redact = redactorOf(["hunter2-secret", "hunter2"]);

  test("replaces each secret, the longest first", () => {
    expect(redact("a hunter2-secret b hunter2 c")).toBe(
      "a [redacted] b [redacted] c",
    );
  });

  test("hides tokens and the query and fragment of URLs", () => {
    expect(
      redact(
        "open https://resolay.example.test/sign-in/link#token=abc and https://auth.example.test/cb?code=x&state=y and token=zzz",
      ),
    ).toBe(
      "open https://resolay.example.test/sign-in/link and https://auth.example.test/cb and token=[redacted]",
    );
  });

  test("hides a secret learned during the run, bare or in the path of the sign-in link API", () => {
    const learning = redactorOf([]);
    learning.alsoHide("one-time-AbC_123");
    expect(
      learning(
        "GET /api/v1/sign-in-links/one-time-AbC_123 failed for one-time-AbC_123, and /api/v1/sign-in-links/another-one too",
      ),
    ).toBe(
      "GET /api/v1/sign-in-links/[redacted] failed for [redacted], and /api/v1/sign-in-links/[redacted] too",
    );
  });

  test("keeps a path with a query when it has no scheme", () => {
    expect(redact("at /sign-in?denied=password-only")).toBe(
      "at /sign-in?denied=password-only",
    );
  });

  test("reaches every string of a report", () => {
    expect(
      redactDeep({ a: ["x hunter2"], b: { c: "hunter2" }, d: 1 }, redact),
    ).toEqual({ a: ["x [redacted]"], b: { c: "[redacted]" }, d: 1 });
  });
});
