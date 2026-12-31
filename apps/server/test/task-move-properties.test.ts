import {
  ActorId,
  type ActorRef,
  CommentId,
  Handle,
  LabelId,
  OutcomeId,
  ProjectId,
  StatusId,
  StatusType,
  type Task,
  TaskChangeId,
  TaskId,
  TaskIdentifier,
} from "@resolay/schema";
import fc from "fast-check";
import { expect, test } from "vitest";
import {
  applyTaskPatch,
  type LabelPlacement,
  noGraph,
  type StatusOption,
  type TaskContext,
  type Writer,
} from "../src/domain/tasks.ts";
import {
  changeVisibility,
  createProject,
  joinAsOwner,
  setUpWorkspace,
} from "./fixtures.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import {
  addStatus,
  newTask,
  patchTask,
  person,
  projectStatuses,
  readTask,
  storedRows,
  taskAction,
  written,
} from "./task-fixtures.ts";

const uuid = (prefix: string, n: number) =>
  `${prefix}-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;

const source = ProjectId.parse(uuid("00000001", 1));
const target = ProjectId.parse(uuid("00000001", 2));
const linkedOutcome = OutcomeId.parse(uuid("00000001", 3));

const people: ActorRef[] = ["ada", "bo", "cy", "di"].map((handle, i) => ({
  id: ActorId.parse(uuid("00000002", i)),
  kind: "human",
  handle: Handle.parse(handle),
  displayName: handle,
}));
const mover: Writer = { id: people[0]?.id as ActorId, kind: "human" };
const names = ["Backlog", "Todo", "Doing", "Review", "Done", "Dropped"];
const typesThatNeverRunOut = StatusType.options.filter(
  (type) => type !== "triage",
);
const closedTypes: ReadonlySet<StatusType> = new Set(["completed", "canceled"]);

const statusList = (projectId: ProjectId, offset: number) =>
  fc
    .uniqueArray(
      fc.record({
        name: fc.constantFrom(...names),
        type: fc.constantFrom(...StatusType.options),
      }),
      { maxLength: 6, selector: (status) => status.name },
    )
    .map((drafts) => [
      ...drafts,
      ...typesThatNeverRunOut
        .filter((type) => !drafts.some((draft) => draft.type === type))
        .map((type) => ({ name: type, type })),
    ])
    .map((drafts): StatusOption[] =>
      drafts.map((draft, i) => ({
        ...draft,
        id: StatusId.parse(uuid("00000003", offset + i)),
        projectId,
      })),
    );

const placements: [LabelId, LabelPlacement][] = [
  [LabelId.parse(uuid("00000005", 1)), { projectId: null, groupId: null }],
  [LabelId.parse(uuid("00000005", 2)), { projectId: null, groupId: null }],
  [LabelId.parse(uuid("00000005", 3)), { projectId: source, groupId: null }],
  [LabelId.parse(uuid("00000005", 4)), { projectId: source, groupId: null }],
];
const labels = new Map(placements);
const holder = fc.option(fc.constantFrom(...people.map((ref) => ref.id)), {
  nil: null,
});

const scenario = fc
  .record({
    sourceStatuses: statusList(source, 0),
    targetStatuses: statusList(target, 100),
    labelIds: fc.subarray(placements.map(([id]) => id)),
    assigneeId: holder,
    delegateId: holder,
    members: fc.subarray(people.map((ref) => ref.id)),
    targetParticipates: fc.boolean(),
  })
  .chain((drafted) =>
    fc
      .constantFrom(...drafted.sourceStatuses)
      .map((status) => ({ ...drafted, status })),
  );

const typeRank = (type: StatusType) => StatusType.options.indexOf(type);

test("a move lands the task in the target with a target status chosen by name, then type, then nearest type, among the closed statuses only when the task is closed, or the first triage status for an open task moved by an outsider, keeps only workspace labels and member holders, and writes one history entry", () => {
  fc.assert(
    fc.property(scenario, (drafted) => {
      const delegateId =
        drafted.delegateId === drafted.assigneeId ? null : drafted.delegateId;
      const before: Task = {
        id: TaskId.parse(uuid("00000006", 1)),
        identifier: TaskIdentifier.parse("SRC-4"),
        projectId: source,
        outcomeId: linkedOutcome,
        number: 4,
        title: "Moves",
        description: "",
        statusId: drafted.status.id,
        priority: 0,
        assigneeId: drafted.assigneeId,
        delegateId,
        holderId: delegateId ?? drafted.assigneeId,
        creatorId: mover.id,
        parentId: null,
        labelIds: [...drafted.labelIds].sort(),
        dueOn: null,
        isBlocked: false,
        childCounts: {
          triage: 0,
          backlog: 0,
          unstarted: 0,
          started: 0,
          completed: 0,
          canceled: 0,
        },
        pullRequestCount: 0,
        version: 3,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        completedAt: null,
        canceledAt: null,
        archivedAt: null,
      };
      const context: TaskContext = {
        outcome: drafted.targetParticipates
          ? { id: linkedOutcome, archived: false }
          : null,
        statuses: [...drafted.targetStatuses, ...drafted.sourceStatuses],
        labels,
        actors: new Map(people.map((ref) => [ref.id, ref])),
        handoffMentions: [],
        newDescriptionMentions: [],
        graph: noGraph,
        at: "2026-12-06T00:00:00.000Z",
        ids: {
          change: TaskChangeId.parse(uuid("00000007", 1)),
          comment: CommentId.parse(uuid("00000008", 1)),
        },
      };
      const write = applyTaskPatch(
        {
          kind: "update",
          task: before,
          standing: {
            statusType: drafted.status.type,
            statusSince: before.createdAt,
            holderSince: before.holderId && before.createdAt,
            awaitsHolder: false,
            handedBack: false,
          },
          destination: {
            projectId: target,
            number: 9,
            identifier: TaskIdentifier.parse("DST-9"),
          },
        },
        {},
        mover,
        new Set(drafted.members),
        context,
      );
      if ("problem" in write) throw new Error(write.problem);
      const { task, change } = write;
      expect(task).toMatchObject({
        projectId: target,
        outcomeId: drafted.targetParticipates ? linkedOutcome : null,
        number: 9,
        identifier: "DST-9",
        version: 4,
      });

      const closed = closedTypes.has(drafted.status.type);
      const candidates = closed
        ? drafted.targetStatuses.filter((status) =>
            closedTypes.has(status.type),
          )
        : drafted.targetStatuses;
      const landed = candidates.find((status) => status.id === task.statusId);
      expect(landed).toBeDefined();
      const triage = drafted.targetStatuses.find(
        (status) => status.type === "triage",
      );
      const sameName = candidates.find(
        (status) => status.name === drafted.status.name,
      );
      const distance = (type: StatusType) =>
        Math.abs(typeRank(type) - typeRank(drafted.status.type));
      if (!closed && triage && !drafted.members.includes(mover.id)) {
        expect(landed).toBe(triage);
      } else if (sameName) {
        expect(landed).toBe(sameName);
      } else {
        const nearest = Math.min(
          ...candidates.map((status) => distance(status.type)),
        );
        expect(distance(landed?.type ?? "triage")).toBe(nearest);
        expect(candidates.find((status) => status.type === landed?.type)).toBe(
          landed,
        );
      }

      expect(task.labelIds).toEqual(
        before.labelIds.filter((id) => labels.get(id)?.projectId === null),
      );
      for (const field of ["assigneeId", "delegateId"] as const) {
        const kept = before[field];
        expect(task[field]).toBe(
          kept !== null && drafted.members.includes(kept) ? kept : null,
        );
      }
      expect(task.holderId).toBe(task.delegateId ?? task.assigneeId);
      expect(change?.changes).toMatchObject({
        projectId: { from: source, to: target },
        identifier: { from: "SRC-4", to: "DST-9" },
      });
      expect(change?.changes.outcomeId).toEqual(
        drafted.targetParticipates
          ? undefined
          : { from: linkedOutcome, to: null },
      );
      expect(change?.relay).toBe(
        task.assigneeId !== before.assigneeId ||
          task.delegateId !== before.delegateId,
      );
      expect(
        write.events.filter((event) => event.projectId !== target),
      ).toEqual([]);
    }),
    { numRuns: 500 },
  );
});

type Placement = "source" | "target" | "other";
type DraftedSubTask = {
  parent: number;
  project: Placement;
  archived: boolean;
  status: string;
  link: "shared" | "source" | null;
};

const sourceNames = ["Backlog", "Todo", "In Progress", "Done", "Canceled"];
const projectLink = fc.constantFrom("shared", "source", null);

const subTree = fc.record({
  rootStatus: fc.constantFrom(...sourceNames, "Review"),
  rootLink: projectLink,
  subTasks: fc
    .array(
      fc.record({
        parent: fc.nat(),
        project: fc.constantFrom<Placement>(
          "source",
          "source",
          "source",
          "target",
          "other",
        ),
        archived: fc.nat({ max: 3 }).map((roll) => roll === 0),
        status: fc.constantFrom(...sourceNames, "Review"),
        link: projectLink,
      }),
      { maxLength: 7 },
    )
    .map((drafts): DraftedSubTask[] =>
      drafts.map((draft, i) => ({ ...draft, parent: draft.parent % (i + 1) })),
    ),
  sourceReview: fc.constantFrom(...StatusType.options),
  targetReview: fc.constantFrom(...StatusType.options),
  targetTriage: fc.boolean(),
  mover: fc.constantFrom("member", "outsider"),
});

function subTasksThatMove(
  subTasks: readonly DraftedSubTask[],
  ids: readonly string[],
): number[] {
  const moving: number[] = [];
  let level = [0];
  while (level.length > 0) {
    level = level
      .flatMap((parent) => {
        const children = subTasks.flatMap((draft, i) =>
          draft.parent === parent && !draft.archived ? [i + 1] : [],
        );
        return children.every(
          (node) => subTasks[node - 1]?.project === "source",
        )
          ? children
          : [];
      })
      .sort((a, b) => ((ids[a] ?? "") < (ids[b] ?? "") ? -1 : 1));
    moving.push(...level);
  }
  return moving;
}

test("a move numbers its eligible sub-tasks breadth-first, keeps closed tasks closed, and keeps each project link only when the destination team takes part", {
  timeout: 300_000,
}, async () => {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const api = outcomes(workspace, alice.credentials);
  let run = 0;
  await fc.assert(
    fc.asyncProperty(subTree, async (drafted) => {
      run += 1;
      const keys = { source: `S${run}`, target: `T${run}`, other: `O${run}` };
      const projects = {
        source: await createProject(workspace, alice.credentials, keys.source),
        target: await createProject(workspace, alice.credentials, keys.target),
        other: await createProject(workspace, alice.credentials, keys.other),
      };
      if (drafted.mover === "outsider") {
        await joinAsOwner(workspace, keys.source);
        expect(
          (
            await changeVisibility(
              workspace,
              alice.credentials,
              keys.target,
              "public",
            )
          ).status,
        ).toBe(200);
      }
      const shared = result(
        await api.create({
          name: "Shared",
          leadTeamId: projects.source.id,
          teamIds: [projects.target.id, projects.other.id],
        }),
        201,
      );
      const local = result(
        await api.create({ name: "Source", leadTeamId: projects.source.id }),
        201,
      );
      const linkFor = (link: DraftedSubTask["link"], project: Placement) =>
        link === "shared"
          ? shared.id
          : link === "source" && project === "source"
            ? local.id
            : null;
      await addStatus(
        workspace,
        keys.source,
        "Review",
        drafted.sourceReview,
        alice.credentials,
      );
      await addStatus(
        workspace,
        keys.target,
        "Review",
        drafted.targetReview,
        alice.credentials,
      );
      if (drafted.targetTriage) {
        await addStatus(
          workspace,
          keys.target,
          "Inbox",
          "triage",
          alice.credentials,
        );
      }
      const sourceStatuses = await projectStatuses(
        workspace,
        keys.source,
        alice.credentials,
      );
      const targetStatuses = await projectStatuses(
        workspace,
        keys.target,
        alice.credentials,
      );
      const statusNamed = (name: string) =>
        sourceStatuses.find((status) => status.name === name)?.id;

      const root = await newTask(workspace, alice.credentials, {
        projectId: projects.source.id,
        title: "Root",
        statusId: statusNamed(drafted.rootStatus),
        outcomeId: linkFor(drafted.rootLink, "source"),
      });
      const nodes: Task[] = [root];
      for (const draft of drafted.subTasks) {
        nodes.push(
          await newTask(workspace, alice.credentials, {
            projectId: projects[draft.project].id,
            title: "Sub-task",
            parentId: nodes[draft.parent]?.id,
            outcomeId: linkFor(draft.link, draft.project),
            ...(draft.project === "source" && {
              statusId: statusNamed(draft.status),
            }),
          }),
        );
      }
      const subTaskNodes = nodes.slice(1);
      for (const [i, node] of subTaskNodes.entries()) {
        if (!drafted.subTasks[i]?.archived) continue;
        const archived = await taskAction(
          workspace,
          alice.credentials,
          node.id,
          "archive",
        );
        expect(archived.status).toBe(200);
      }
      const before: { task: Task; changes: number }[] = [];
      for (const node of nodes) {
        before.push({
          task: await readTask(workspace, alice.credentials, node.id),
          changes: await storedRows(workspace, "task_change", node.id),
        });
      }

      const mover =
        drafted.mover === "member" ? alice.credentials : workspace.admin;
      const { task: answered } = written(
        await patchTask(workspace, mover, root.identifier, {
          projectId: projects.target.id,
        }),
      );
      expect(answered.id).toBe(root.id);

      const moving = [
        0,
        ...subTasksThatMove(
          drafted.subTasks,
          nodes.map((node) => node.id),
        ),
      ];
      const firstNumber =
        drafted.subTasks.filter((draft) => draft.project === "target").length +
        1;
      const closed = new Set(
        [...sourceStatuses, ...targetStatuses].flatMap((status) =>
          closedTypes.has(status.type) ? [status.id] : [],
        ),
      );
      const triage = targetStatuses.find((status) => status.type === "triage");
      for (const [index, node] of nodes.entries()) {
        const was = before[index];
        if (!was) throw new Error(`No snapshot of node ${index}`);
        const after = await readTask(workspace, alice.credentials, node.id);
        const changes = await storedRows(workspace, "task_change", node.id);
        const place = moving.indexOf(index);
        if (place === -1) {
          expect(after).toEqual(was.task);
          expect(changes).toBe(was.changes);
          continue;
        }
        expect(after).toMatchObject({
          projectId: projects.target.id,
          identifier: `${keys.target}-${firstNumber + place}`,
          outcomeId:
            was.task.outcomeId === local.id ? null : was.task.outcomeId,
        });
        expect(changes).toBe(was.changes + 1);
        expect(targetStatuses.map((status) => status.id)).toContain(
          after.statusId,
        );
        if (closed.has(was.task.statusId)) {
          expect(closed.has(after.statusId)).toBe(true);
        } else if (drafted.mover === "outsider" && triage) {
          expect(after.statusId).toBe(triage.id);
        }
      }
      const invalid = await workspace.pool.query(
        "SELECT task.id FROM task LEFT JOIN outcome_team ON task.outcome_id = outcome_team.outcome_id AND task.project_id = outcome_team.team_id WHERE task.outcome_id IS NOT NULL AND outcome_team.team_id IS NULL",
      );
      expect(invalid.rows).toEqual([]);
    }),
    { numRuns: 40 },
  );
});
