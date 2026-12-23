import {
  ActorId,
  OutcomeId,
  ProjectId,
  problemType,
  Status,
  StatusId,
} from "@resolay/schema";
import { ProblemError } from "@resolay/sdk";
import { describe, expect, test } from "vitest";
import {
  type ComposeDraft,
  createBody,
  defaultStatusOf,
  eligibleOutcomeId,
  emptyDraft,
  firstProblem,
  forgetComposeDraft,
  inContext,
  inProject,
  keepComposeDraft,
  keptComposeDraft,
  missingFields,
  refusedFields,
} from "./compose-draft.ts";

const garden = ProjectId.parse("01938f3e-0000-7000-8000-000000000001");
const orchard = ProjectId.parse("01938f3e-0000-7000-8000-000000000002");
const todo = StatusId.parse("01938f3e-0000-7000-8000-000000000011");
const doing = StatusId.parse("01938f3e-0000-7000-8000-000000000012");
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

describe("inContext", () => {
  test("a status column sets its project and its status", () => {
    expect(
      inContext(
        { ...emptyDraft, title: "Prune" },
        { projectId: orchard, statusId: doing },
        new Set(),
      ),
    ).toEqual({
      ...emptyDraft,
      title: "Prune",
      projectId: orchard,
      statusId: doing,
    });
  });

  test("a page in the same project keeps the status chosen before", () => {
    expect(inContext(draft, { projectId: garden }, new Set())).toBe(draft);
  });

  test("a contextual team change carries the project choice into eligibility checking", () => {
    const linked = { ...draft, outcomeId: outcome };
    const moved = inContext(linked, { projectId: orchard }, new Set());
    expect(eligibleOutcomeId(moved, [{ id: outcome }])).toBe(outcome);
  });
});

describe("defaultStatusOf", () => {
  test("is the first triage status, as the server picks it", () => {
    expect(
      defaultStatusOf([
        status("Backlog", "backlog", 1),
        status("Later", "triage", 3),
        status("Triage", "triage", 2),
      ])?.name,
    ).toBe("Triage");
  });

  test("is the first backlog status when there is no triage", () => {
    expect(
      defaultStatusOf([
        status("Todo", "unstarted", 1),
        status("Icebox", "backlog", 3),
        status("Backlog", "backlog", 2),
      ])?.name,
    ).toBe("Backlog");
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
      createBody({ ...draft, statusId: null, assigneeId: null }, []),
    ).toEqual({
      projectId: garden,
      title: "Water the ferns",
      description: "Twice a week.",
      priority: 2,
    });
    expect(createBody(draft, [])).toMatchObject({
      statusId: todo,
      assigneeId: ada,
    });
  });

  test("sends a project only when it is eligible for the chosen team", () => {
    const linked = { ...draft, outcomeId: outcome };
    expect(createBody(linked, [{ id: outcome }]).outcomeId).toBe(outcome);
    expect(createBody(linked, [])).not.toHaveProperty("outcomeId");
  });
});

describe("the kept draft", () => {
  test("lasts until it is forgotten", () => {
    keepComposeDraft(ada, draft);
    expect(keptComposeDraft(ada)).toBe(draft);
    forgetComposeDraft();
    expect(keptComposeDraft(ada)).toEqual(emptyDraft);
  });

  test("discards the draft and its project when the user changes", () => {
    keepComposeDraft(ada, { ...draft, outcomeId: outcome });
    expect(keptComposeDraft(grace)).toEqual(emptyDraft);
    expect(keptComposeDraft(ada)).toEqual(emptyDraft);
  });
});
