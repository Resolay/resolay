import {
  ActorId,
  OutcomeId,
  ProjectId,
  problemType,
  Status,
  StatusId,
} from "@resolay/schema";
import { ProblemError } from "@resolay/sdk";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  type ComposeDraft,
  createBody,
  defaultStatusOf,
  eligibleOutcomeId,
  emptyDraft,
  firstProblem,
  forgetComposeDraft,
  inProject,
  keepComposeDraft,
  keptComposeDraft,
  maxPastedTasks,
  maxTitleLength,
  memberStatusId,
  missingFields,
  parsePastedTitles,
  refusedFields,
} from "./compose-draft.ts";

const garden = ProjectId.parse("01938f3e-0000-7000-8000-000000000001");
const orchard = ProjectId.parse("01938f3e-0000-7000-8000-000000000002");
const todo = StatusId.parse("01938f3e-0000-7000-8000-000000000011");
const ada = ActorId.parse("01938f3e-0000-7000-8000-000000000021");
const grace = ActorId.parse("01938f3e-0000-7000-8000-000000000022");
const outcome = OutcomeId.parse("01938f3e-0000-7000-8000-000000000023");

const draft: ComposeDraft & { projectId: ProjectId } = {
  projectId: garden,
  outcomeId: null,
  title: "Water the ferns",
  description: "Twice a week.",
  statusId: todo,
  priority: 2,
  assigneeId: ada,
  delegateId: null,
  handoffNote: "",
  labelIds: [],
  dueOn: "2026-12-31",
};

function status(name: string, type: Status["type"], position: number): Status {
  return Status.parse({
    id: `01938f3e-0000-7000-8000-0000000001${String(position).padStart(2, "0")}`,
    projectId: garden,
    name,
    type,
    color: "#82868e",
    position,
  });
}

describe("inProject", () => {
  test("moving to another project drops the status and keeps the text, the priority and an assignee who is an active member there", () => {
    expect(inProject(draft, orchard, new Set([ada]))).toEqual({
      ...draft,
      projectId: orchard,
      statusId: null,
    });
  });

  test("an assignee who is not an active member of the new project is dropped", () => {
    expect(inProject(draft, orchard, new Set([grace])).assigneeId).toBeNull();
  });

  test("moving to another project drops the values of the list's filter", () => {
    const start = { priority: 1 as const };
    const moved = inProject({ ...draft, start }, orchard);
    expect(moved.start).toBeUndefined();
  });

  test("choosing the same project changes nothing", () => {
    expect(inProject(draft, garden, new Set())).toBe(draft);
  });

  test("a team change carries the project choice until eligibility can be checked", () => {
    const linked = { ...draft, outcomeId: outcome };
    const moved = inProject(linked, orchard, new Set());
    expect(eligibleOutcomeId(moved, [{ id: outcome }])).toBe(outcome);
    expect(eligibleOutcomeId(moved, [])).toBeNull();
    expect(inProject(linked, null).outcomeId).toBeNull();
  });
});

describe("defaultStatusOf", () => {
  const withoutTriage = [
    status("Todo", "unstarted", 1),
    status("Icebox", "backlog", 3),
    status("Backlog", "backlog", 2),
  ];

  test.each<[string, Status[], boolean | undefined, string]>([
    [
      "triage for a non-member, as the server picks it",
      [
        status("Backlog", "backlog", 1),
        status("Later", "triage", 3),
        status("Triage", "triage", 2),
      ],
      undefined,
      "Triage",
    ],
    [
      "backlog for a team member even when the team has triage",
      [
        status("Triage", "triage", 0),
        status("Icebox", "backlog", 3),
        status("Backlog", "backlog", 2),
      ],
      true,
      "Backlog",
    ],
    ["backlog without triage", withoutTriage, undefined, "Backlog"],
    ["backlog for a member without triage", withoutTriage, true, "Backlog"],
  ])("is the first status of %s", (_, statuses, member, name) => {
    expect(defaultStatusOf(statuses, member)?.name).toBe(name);
  });
});

describe("memberStatusId", () => {
  test("returns the first backlog status only for a member of a team with triage", () => {
    const backlog = status("Backlog", "backlog", 2);
    const withTriage = [
      status("Triage", "triage", 0),
      status("Icebox", "backlog", 3),
      backlog,
    ];
    const withoutTriage = [
      status("Todo", "unstarted", 1),
      status("Icebox", "backlog", 3),
      backlog,
    ];
    expect(memberStatusId(withTriage, true)).toBe(backlog.id);
    expect(memberStatusId(withTriage, false)).toBeNull();
    expect(memberStatusId(withoutTriage, true)).toBeNull();
    expect(memberStatusId(withoutTriage, false)).toBeNull();
  });
});

describe("problems", () => {
  test("a missing project comes before a blank title", () => {
    const missing = missingFields({ ...emptyDraft, title: "  " });
    expect(missing).toEqual({
      projectId: "Choose a team.",
      title: "Enter a title.",
    });
    expect(firstProblem(missing)).toBe("projectId");
  });

  test("a validation problem lands on the field its pointer names", () => {
    const refused = new ProblemError({
      type: problemType("validation"),
      title: "Validation failed",
      status: 400,
      errors: [{ in: "body", pointer: "/title", detail: "Too long." }],
    } as never);
    expect(refusedFields(refused)).toEqual({ title: "Too long." });
  });

  test("a refused due date lands on Due date", () => {
    const refused = new ProblemError({
      type: problemType("validation"),
      title: "Validation failed",
      status: 400,
      errors: [{ in: "body", pointer: "/dueOn", detail: "Too early." }],
    } as never);
    expect(refusedFields(refused)).toEqual({ dueOn: "Too early." });
  });

  test("an assignee who left the project lands on Assignee, and a status of another project on Status", () => {
    const left = new ProblemError({
      type: problemType("actor-not-member"),
      title: "Not a member",
      status: 409,
      detail: "Ada is not an active member of this project.",
    } as never);
    expect(refusedFields(left)).toEqual({
      assigneeId:
        "An assignee, delegate, or subscriber must be an active member of the team",
    });
    const elsewhere = new ProblemError({
      type: problemType("status-not-in-project"),
      title: "Status not in project",
      status: 409,
    } as never);
    expect(refusedFields(elsewhere)).toEqual({
      statusId: "A task's status belongs to the task's team",
    });
  });

  test("a refusal that names no field is left for the form's alert", () => {
    expect(firstProblem(refusedFields(new Error("offline")))).toBeNull();
  });
});

describe("createBody", () => {
  test("sends a status and an assignee only when chosen, so the server's default status applies otherwise", () => {
    expect(
      createBody(
        { ...draft, statusId: null, assigneeId: null, dueOn: null },
        [],
      ),
    ).toEqual({
      projectId: garden,
      title: "Water the ferns",
      description: "Twice a week.",
      priority: 2,
    });
    expect(createBody(draft, [])).toMatchObject({
      statusId: todo,
      assigneeId: ada,
      dueOn: "2026-12-31",
    });
  });

  test("uses the fallback status only when no status was chosen", () => {
    const backlog = status("Backlog", "backlog", 1).id;
    expect(createBody({ ...draft, statusId: null }, [], backlog).statusId).toBe(
      backlog,
    );
    expect(createBody(draft, [], backlog).statusId).toBe(todo);
    expect(
      createBody({ ...draft, statusId: null }, [], null),
    ).not.toHaveProperty("statusId");
  });

  test("sends a project only when it is eligible for the chosen team", () => {
    const linked = { ...draft, outcomeId: outcome };
    expect(createBody(linked, [{ id: outcome }]).outcomeId).toBe(outcome);
    expect(createBody(linked, [])).not.toHaveProperty("outcomeId");
  });
});

function installMemoryStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  });
  return data;
}

describe("the kept draft", () => {
  afterEach(() => {
    forgetComposeDraft();
    vi.unstubAllGlobals();
  });

  test("lasts in sessionStorage until it is forgotten", () => {
    const data = installMemoryStorage();
    keepComposeDraft(ada, draft);
    expect(keptComposeDraft(ada)).toEqual(draft);
    expect(data.has("resolay-compose-draft")).toBe(true);
    forgetComposeDraft();
    expect(data.size).toBe(0);
    expect(keptComposeDraft(ada)).toBe(emptyDraft);
  });

  test("discards the draft and its project when the user changes", () => {
    const data = installMemoryStorage();
    keepComposeDraft(ada, { ...draft, outcomeId: outcome });
    expect(keptComposeDraft(grace)).toBe(emptyDraft);
    expect(data.size).toBe(0);
    expect(keptComposeDraft(ada)).toBe(emptyDraft);
  });

  test("forgets another person's draft while keeping the same person's draft", () => {
    const data = installMemoryStorage();
    keepComposeDraft(ada, draft);
    forgetComposeDraft(ada);
    expect(keptComposeDraft(ada)).toEqual(draft);
    forgetComposeDraft(grace);
    expect(data.size).toBe(0);
    expect(keptComposeDraft(ada)).toBe(emptyDraft);
  });

  test("fills missing fields of an incomplete stored draft from emptyDraft", () => {
    const data = installMemoryStorage();
    data.set(
      "resolay-compose-draft",
      JSON.stringify({ userId: ada, drafts: { projectId: garden } }),
    );
    expect(keptComposeDraft(ada)).toEqual({ ...emptyDraft, projectId: garden });
  });

  test("treats unparseable or malformed stored data as empty", () => {
    const data = installMemoryStorage();
    data.set("resolay-compose-draft", "{not json");
    expect(keptComposeDraft(ada)).toBe(emptyDraft);
    data.set(
      "resolay-compose-draft",
      JSON.stringify({ userId: ada, drafts: null }),
    );
    expect(keptComposeDraft(ada)).toBe(emptyDraft);
  });

  test("keeps the draft in memory when sessionStorage is full or blocked", () => {
    const refuse = () => {
      throw new DOMException("Storage refused", "QuotaExceededError");
    };
    vi.stubGlobal("sessionStorage", {
      getItem: () => null,
      setItem: refuse,
      removeItem: () => {},
    });
    expect(() => keepComposeDraft(ada, draft)).not.toThrow();
    expect(keptComposeDraft(ada)).toEqual(draft);
    forgetComposeDraft();
    expect(keptComposeDraft(ada)).toBe(emptyDraft);

    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      get() {
        throw new DOMException("Blocked", "SecurityError");
      },
    });
    expect(() => keepComposeDraft(ada, draft)).not.toThrow();
    expect(keptComposeDraft(ada)).toEqual(draft);
    expect(keptComposeDraft(grace)).toBe(emptyDraft);
    expect(keptComposeDraft(ada)).toBe(emptyDraft);
  });

  test("keeps the text in storage when only the request copy exceeds quota", () => {
    const data = installMemoryStorage();
    const set = sessionStorage.setItem;
    sessionStorage.setItem = (key, value) => {
      if (JSON.parse(value).drafts.retry)
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      set(key, value);
    };
    expect(
      keepComposeDraft(ada, { ...draft, retry: { body: "Proof", key: "key" } }),
    ).toBe(true);
    expect(
      JSON.parse(data.get("resolay-compose-draft") ?? "null").drafts,
    ).toEqual(draft);
  });

  test("keeps pasted title lists and per-item retries, and drops only retries on quota overflow", () => {
    const data = installMemoryStorage();
    const withList: ComposeDraft = {
      ...draft,
      titles: [
        { id: "a", title: "First", retry: { body: "b1", key: "k1" } },
        { id: "b", title: "Second" },
      ],
    };
    keepComposeDraft(ada, withList);
    expect(keptComposeDraft(ada).titles).toEqual(withList.titles);
    expect(inProject(withList, orchard, new Set([ada])).titles).toEqual([
      { id: "a", title: "First" },
      { id: "b", title: "Second" },
    ]);

    const set = sessionStorage.setItem;
    sessionStorage.setItem = (key, value) => {
      if (
        JSON.parse(value).drafts.titles?.some(
          (t: { retry?: unknown }) => t.retry,
        )
      )
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      set(key, value);
    };
    expect(keepComposeDraft(ada, withList)).toBe(true);
    expect(
      JSON.parse(data.get("resolay-compose-draft") ?? "null").drafts.titles,
    ).toEqual([
      { id: "a", title: "First" },
      { id: "b", title: "Second" },
    ]);
  });
});

describe("pasted title lists", () => {
  test("strips leading list and checklist markers and drops empty lines", () => {
    const raw = [
      "- First task",
      "* Second task",
      "• Third task",
      "1. Fourth task",
      "2) Fifth task",
      "[ ] Sixth task",
      "[x] Seventh task",
      "- [X] Eighth task",
      "   ",
      "- ",
      "[ ]",
      "3.14 pi",
      "-flag stays",
    ].join("\r\n");
    expect(parsePastedTitles(raw)).toEqual([
      "First task",
      "Second task",
      "Third task",
      "Fourth task",
      "Fifth task",
      "Sixth task",
      "Seventh task",
      "Eighth task",
      "3.14 pi",
      "-flag stays",
    ]);
  });

  test("refuses more than 50 lines, empty lines, and titles longer than the limit", () => {
    const overLimit = Array.from({ length: maxPastedTasks + 1 }, (_, i) => ({
      id: String(i),
      title: `Task ${i + 1}`,
    }));
    expect(missingFields({ ...draft, titles: overLimit }).title).toContain(
      String(maxPastedTasks),
    );
    expect(
      missingFields({
        ...draft,
        titles: [
          { id: "1", title: "Good" },
          { id: "2", title: "   " },
        ],
      }).title,
    ).toBe("Enter a title for every task.");
    expect(
      missingFields({
        ...draft,
        titles: [
          { id: "1", title: "Good" },
          { id: "2", title: "a".repeat(maxTitleLength + 1) },
        ],
      }).title,
    ).toContain("500");
    expect(
      missingFields({
        ...draft,
        titles: [
          { id: "1", title: "Good" },
          { id: "2", title: "a".repeat(maxTitleLength) },
        ],
      }),
    ).toEqual({});
  });
});
