import { stripVTControlCharacters } from "node:util";

export type CheckStatus = "pass" | "fail" | "not-run";

export type Check = { name: string; status: CheckStatus; detail: string };

export const stepTitles = {
  1: "JIT sign-in",
  2: "A member linked by verified email",
  3: "An admin refused linking by email",
  4: "The break-glass admin refused",
  5: "Explicit linking for an admin",
  6: "Password sign-in off",
  7: "Break-glass sign-in link",
  8: "The Generic OIDC preset",
} as const;

export type StepNumber = keyof typeof stepTitles;

export const stepNumbers = Object.keys(stepTitles).map(Number) as StepNumber[];

export type StepResult = {
  step: StepNumber;
  title: string;
  status: CheckStatus;
  at: string;
  reason: string;
  checks: Check[];
};

export type RestoreItem = { what: string; outcome: string; ok: boolean };

export type ChecklistReport = {
  startedAt: string;
  finishedAt: string;
  instanceVersion: string;
  emailTrust: string;
  resolayUrl: string;
  preflight: { status: "pass" | "fail"; reason: string };
  interruptedBy: string | null;
  steps: StepResult[];
  restored: RestoreItem[];
};

const severity: Record<CheckStatus, number> = {
  pass: 0,
  "not-run": 1,
  fail: 2,
};

export function worstOf(statuses: readonly CheckStatus[]): CheckStatus {
  return statuses.reduce<CheckStatus>(
    (worst, status) => (severity[status] > severity[worst] ? status : worst),
    "pass",
  );
}

export function stepResultOf(
  step: StepNumber,
  checks: Check[],
  at: string,
): StepResult {
  const status =
    checks.length === 0
      ? "not-run"
      : worstOf(checks.map((check) => check.status));
  const first = checks.find((check) => check.status === status);
  return {
    step,
    title: stepTitles[step],
    status,
    at,
    reason:
      status === "pass" || first === undefined
        ? ""
        : `${first.name}: ${first.detail}`,
    checks,
  };
}

export function notRunSteps(reason: string, at: string): StepResult[] {
  return stepNumbers.map((step) => ({
    step,
    title: stepTitles[step],
    status: "not-run",
    at,
    reason,
    checks: [],
  }));
}

export function passedAndRestored(report: ChecklistReport): boolean {
  return (
    report.interruptedBy === null &&
    report.steps.length === stepNumbers.length &&
    report.steps.every((step) => step.status === "pass") &&
    report.restored.every((item) => item.ok)
  );
}

function cell(text: string): string {
  return text.replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
}

function resultOf(step: StepResult): string {
  return step.reason === "" ? step.status : `${step.status}: ${step.reason}`;
}

export function renderMarkdown(report: ChecklistReport): string {
  const lines = [
    "# Manual checklist against Authentik",
    "",
    `- Resolay: ${report.resolayUrl}`,
    `- Instance version: ${report.instanceVersion}`,
    `- Email trust: ${report.emailTrust}`,
    `- Started: ${report.startedAt}`,
    `- Finished: ${report.finishedAt}`,
    `- Preflight: ${report.preflight.status}${report.preflight.reason === "" ? "" : `: ${cell(report.preflight.reason)}`}`,
    ...(report.interruptedBy === null
      ? []
      : [`- Interrupted by ${report.interruptedBy}`]),
    "",
    "| Step | Date | Instance version | Result |",
    "| --- | --- | --- | --- |",
    ...report.steps.map(
      (step) =>
        `| ${step.step} | ${step.at.slice(0, 10)} | ${cell(report.instanceVersion)} | ${cell(resultOf(step))} |`,
    ),
    "",
    "## Checks",
    "",
    ...report.steps.flatMap((step) => [
      `### ${step.step}. ${step.title}`,
      "",
      ...(step.checks.length === 0
        ? [`- ${step.status}: ${cell(step.reason)}`]
        : step.checks.map(
            (check) =>
              `- ${check.status}: ${cell(check.name)}${check.detail === "" ? "" : `. ${cell(check.detail)}`}`,
          )),
      "",
    ]),
    "## Restored",
    "",
    ...(report.restored.length === 0
      ? ["- Nothing to restore."]
      : report.restored.map(
          (item) =>
            `- ${item.ok ? "" : "NOT RESTORED. "}${cell(item.what)}: ${cell(item.outcome)}`,
        )),
    "",
  ];
  return lines.join("\n");
}

const redacted = "[redacted]";

export type Redact = ((text: string) => string) & {
  alsoHide(secret: string): void;
};

export function redactorOf(secrets: Iterable<string>): Redact {
  const known = new Set<string>();
  const redact = (text: string) => {
    let safe = text;
    const longestFirst = [...known].sort((a, b) => b.length - a.length);
    for (const secret of longestFirst) safe = safe.split(secret).join(redacted);
    return safe
      .replace(/token=[^\s"'&#]+/g, `token=${redacted}`)
      .replace(/(\/sign-in-links\/)[^\s"'/?#]+/g, `$1${redacted}`)
      .replace(/(https?:\/\/[^\s"'?#]+)[?#][^\s"']*/g, "$1");
  };
  const alsoHide = (secret: string) => {
    if (secret !== "") known.add(secret);
  };
  for (const secret of secrets) alsoHide(secret);
  return Object.assign(redact, { alsoHide });
}

export function redactedBrief(error: unknown, redact: Redact): string {
  const raw = error instanceof Error ? error.message : String(error);
  const [beforeCallLog = ""] = stripVTControlCharacters(redact(raw)).split(
    "Call log:",
    1,
  );
  return beforeCallLog.replace(/\s+/g, " ").trim().slice(0, 400);
}

export function redactDeep<Value>(value: Value, redact: Redact): Value {
  if (typeof value === "string") return redact(value) as Value;
  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, redact)) as Value;
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        redactDeep(item, redact),
      ]),
    ) as Value;
  }
  return value;
}
