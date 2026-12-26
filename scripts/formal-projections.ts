import { registerHooks } from "node:module";
import type {
  ActorId,
  DependencyId,
  TaskId,
  TaskIdentifier,
} from "@resolay/schema";
import type {
  TaskContext,
  TaskPatch,
} from "../apps/server/src/domain/tasks.ts";
import type { DependencyCase, ParentCase } from "../formal/graph.tla.ts";
import {
  blockingCycle,
  dependencyKey,
  type Parent,
  parentKey,
  tasks,
  type Vertex,
  vertexOf,
  vertices,
} from "../formal/graph-inputs.ts";
import type { PatchCase } from "../formal/handoff.tla.ts";
import {
  type Actor,
  actorIds,
  at,
  changeId,
  commentId,
  desiredNote,
  expectedAssignment,
  expectedPayload,
  human,
  isDeparture,
  type Operation,
  payloadKey,
  people,
  projectId,
  standingFixture,
  statusId,
  system,
  targets,
  taskFixture,
} from "../formal/handoff-payload.ts";

function actorNumber(id: ActorId | null): Actor {
  const index = actorIds.indexOf(id);
  if (index === 0 || index === 1 || index === 2) return index;
  throw new Error(`Unexpected actor ${id}`);
}

function ancestorLines(line: Vertex[]): Vertex[][] {
  return [
    line,
    ...vertices
      .filter((vertex) => !line.includes(vertex))
      .flatMap((vertex) => ancestorLines([...line, vertex])),
  ];
}

export async function domainCases() {
  const hook = registerHooks({
    resolve(specifier, context, resolve) {
      if (specifier !== "@resolay/schema") return resolve(specifier, context);
      return resolve(specifier, {
        ...context,
        conditions: [...context.conditions, "@resolay/source"],
      });
    },
  });
  try {
    const [
      { applyTaskPatch, departurePatch, mentionedHandles, noGraph },
      { addDependency },
    ] = await Promise.all([
      import("../apps/server/src/domain/tasks.ts"),
      import("../apps/server/src/domain/dependencies.ts"),
    ]);
    const handles = new Map(
      people.flatMap((ref) => (ref ? [[ref.handle as string, ref.id]] : [])),
    );
    const context: TaskContext = {
      outcome: null,
      statuses: [{ id: statusId, projectId, name: "Backlog", type: "backlog" }],
      labels: new Map(),
      actors: new Map(people.flatMap((ref) => (ref ? [[ref.id, ref]] : []))),
      handoffMentions: [],
      newDescriptionMentions: [],
      graph: noGraph,
      at,
      ids: { change: changeId, comment: commentId },
    };

    const patches: Record<Operation, TaskPatch> = {
      "assign-ada": { assigneeId: actorIds[1] },
      "assign-bob": { assigneeId: actorIds[2] },
      "clear-assignee": { assigneeId: null },
      "delegate-ada": { delegateId: actorIds[1] },
      "delegate-bob": { delegateId: actorIds[2] },
      "clear-delegate": { delegateId: null },
      "hand-back": { delegateId: null, handoffNote: "Back to you." },
      "delegate-with-note": {
        delegateId: actorIds[2],
        handoffNote: "Please take this, @bob.",
      },
      "assign-and-delegate": {
        assigneeId: actorIds[1],
        delegateId: actorIds[2],
        handoffNote: "Please pair on this.",
      },
      left: departurePatch("left", "bob"),
      deactivated: departurePatch("deactivated", "bob"),
      closed: departurePatch("closed", "bob"),
    };
    const payloads: unknown[] = [];
    const payloadIds = new Map<string, number>();
    const identify = (payload: unknown): number => {
      const key = payloadKey(payload);
      const existing = payloadIds.get(key);
      if (existing !== undefined) return existing;
      const index = payloads.length;
      payloads.push(payload);
      payloadIds.set(key, index);
      return index;
    };
    const taskWrites: Record<string, PatchCase> = {};
    for (const [name, patch] of Object.entries(patches) as [
      Operation,
      TaskPatch,
    ][]) {
      const departure = isDeparture(name);
      const target = departure ? 0 : targets[name];
      const memberOptions = target >= 2 ? [target, target - 2] : [target];
      for (const assigneeId of actorIds) {
        for (const delegateId of actorIds) {
          if (assigneeId !== null && assigneeId === delegateId) continue;
          const task = {
            ...taskFixture,
            assigneeId,
            delegateId,
            holderId: delegateId ?? assigneeId,
          };
          for (const member of memberOptions) {
            const members = new Set<ActorId>();
            if (member % 2 === 1) members.add(actorIds[1]);
            if (member >= 2) members.add(actorIds[2]);
            const writePatch = (request: TaskPatch) =>
              applyTaskPatch(
                { kind: "update", task, standing: standingFixture },
                request,
                departure ? system : human,
                members,
                {
                  ...context,
                  handoffMentions: mentionedHandles(
                    request.handoffNote ?? "",
                  ).flatMap((handle) => handles.get(handle) ?? []),
                },
              );
            const write = writePatch(patch);
            const key = `${actorNumber(assigneeId)}/${actorNumber(delegateId)}/${name}/${member}`;
            if ("problem" in write) taskWrites[key] = write;
            else {
              const { task: result, change, handoff, events } = write;
              const before = {
                assignee: actorNumber(assigneeId),
                delegate: actorNumber(delegateId),
                holder: actorNumber(delegateId ?? assigneeId),
              };
              const expected = expectedPayload(
                name,
                before,
                expectedAssignment(name, before),
                desiredNote(name),
              );
              const payload = {
                updatedAt: result.updatedAt,
                change,
                handoff,
                events,
              };
              const actualPayload = identify(payload);
              let withLeaveMessage = actualPayload;
              if (name === "deactivated") {
                const leave = writePatch(patches.left);
                if ("problem" in leave) throw new Error(leave.problem);
                withLeaveMessage = identify({
                  updatedAt: leave.task.updatedAt,
                  change: leave.change,
                  handoff: leave.handoff,
                  events: leave.events,
                });
              }
              taskWrites[key] = {
                assignment: {
                  assignee: actorNumber(result.assigneeId),
                  delegate: actorNumber(result.delegateId),
                  holder: actorNumber(result.holderId),
                },
                hasNote: handoff !== null,
                actualPayload,
                expectedPayload: identify(expected),
                withoutEmbedded:
                  name === "delegate-with-note"
                    ? identify({
                        ...payload,
                        events: events.map((event) =>
                          event.type === "task.assigned" ||
                          event.type === "task.delegated"
                            ? {
                                ...event,
                                data: { ...event.data, handoff: null },
                              }
                            : event,
                        ),
                      })
                    : actualPayload,
                withLeaveMessage,
              };
            }
          }
        }
      }
    }

    const nodes = new Map(
      vertices.map((name, index) => [
        tasks[name],
        {
          ...taskFixture,
          id: tasks[name],
          number: index + 1,
          identifier: `MODEL-${index + 1}` as TaskIdentifier,
          statusType: "backlog" as const,
        },
      ]),
    );
    const node = (id: TaskId) => {
      const result = nodes.get(id);
      if (!result) throw new Error(`Unexpected task ${id}`);
      const { statusType, ...task } = result;
      return { task, statusType };
    };
    const namedVertex = new Map(
      vertices.map((name) => [node(tasks[name]).task.identifier, name]),
    );
    const draft = {
      id: "00000000-0000-7000-8000-000000000018" as DependencyId,
      at,
    };
    const dependency: Record<string, DependencyCase> = {};
    const edges = vertices.flatMap((from) =>
      vertices.map((to) => ({
        blockerId: tasks[from],
        blockedId: tasks[to],
      })),
    );
    for (let mask = 0; mask < 2 ** edges.length; mask += 1) {
      const graph = edges.filter((_, index) => (mask & (1 << index)) !== 0);
      for (const from of vertices) {
        for (const to of vertices) {
          const blockerId = tasks[from];
          const blockedId = tasks[to];
          const exists = graph.some(
            (edge) =>
              edge.blockerId === blockerId && edge.blockedId === blockedId,
          );
          const cycle =
            exists || from === to ? null : blockingCycle(graph, from, to);
          const blockers = graph
            .filter((edge) => edge.blockedId === blockedId)
            .map((edge) => vertexOf(edge.blockerId));
          const key = dependencyKey(from, to, exists, cycle, blockers);
          if (Object.hasOwn(dependency, key)) continue;
          const existing = exists
            ? {
                id: draft.id,
                blockerId,
                blockedId,
                createdAt: at,
                createdById: human.id,
              }
            : null;
          const graphNode = (id: TaskId) => {
            const { task, statusType } = node(id);
            return {
              id,
              identifier: task.identifier,
              projectId: task.projectId,
              outcomeId: task.outcomeId,
              statusType,
            };
          };
          const blocked = node(blockedId);
          const result = addDependency(
            graphNode(blockerId),
            {
              ...blocked,
              task: { ...blocked.task, isBlocked: blockers.length > 0 },
              blockers: blockers.map((name) => graphNode(tasks[name])),
            },
            existing,
            cycle
              ? [blockerId, ...cycle].map((id) => node(id).task.identifier)
              : null,
            draft,
            human,
          );
          if ("problem" in result) {
            dependency[key] =
              result.problem === "dependency-cycle"
                ? {
                    problem: result.problem,
                    cycle: result.cycle.map((step) => {
                      const name =
                        typeof step === "string" && namedVertex.get(step);
                      if (!name)
                        throw new Error(
                          `Unexpected cycle step ${JSON.stringify(step)}`,
                        );
                      return name;
                    }),
                  }
                : { problem: result.problem };
          } else {
            dependency[key] = {
              from: vertexOf(result.dependency.blockerId),
              to: vertexOf(result.dependency.blockedId),
              created: result.created,
            };
          }
        }
      }
    }

    const parent: Record<string, ParentCase> = {};
    const parents: Parent[] = [...vertices, "none"];
    const idOf = (vertex: Parent) => (vertex === "none" ? null : tasks[vertex]);
    for (const from of vertices) {
      for (const to of parents) {
        const lines = to === "none" ? [[]] : ancestorLines([to]);
        for (const current of parents) {
          for (const line of lines) {
            const task = { ...node(tasks[from]).task, parentId: idOf(current) };
            const result = applyTaskPatch(
              { kind: "update", task, standing: standingFixture },
              { parentId: idOf(to) },
              human,
              new Set(),
              {
                ...context,
                graph: {
                  ...noGraph,
                  parentLine: line.map((vertex) => tasks[vertex]),
                },
              },
            );
            parent[parentKey(from, to, current, line)] =
              "problem" in result
                ? { problem: result.problem }
                : {
                    change: result.change !== null,
                    parent:
                      result.task.parentId === null
                        ? "none"
                        : vertexOf(result.task.parentId),
                  };
          }
        }
      }
    }
    return { taskWrites, payloads, graph: { dependency, parent } };
  } finally {
    hook.deregister();
  }
}
