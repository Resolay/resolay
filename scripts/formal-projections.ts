import { registerHooks } from "node:module";
import type {
  ActorId,
  DependencyId,
  TaskId,
  TaskIdentifier,
} from "@resolay/schema";
import type { StoredCustomHeader } from "../apps/server/src/db/schema.ts";
import type {
  TaskContext,
  TaskPatch,
} from "../apps/server/src/domain/tasks.ts";
import type { SecretKey } from "../apps/server/src/secret-box.ts";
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
  type Operation,
  payloadKey,
  people,
  projectId,
  statusId,
  system,
  targets,
  taskFixture,
} from "../formal/handoff-payload.ts";
import type {
  Binding,
  Destination,
  HeaderCases,
  HeaderOpen,
  HeadersField,
  HeaderWrite,
  UrlField,
} from "../formal/webhook-headers.tla.ts";

type CustomHeaders =
  typeof import("../apps/server/src/events/custom-headers.ts");

const destinationUrls: Record<Destination, string> = {
  alpha: "https://alpha.example/hooks",
  beta: "https://beta.example/hooks",
};
const destinations = Object.keys(destinationUrls) as Destination[];

function headerCases(
  {
    CustomHeadersWithoutUrl,
    customHeadersAfter,
    openCustomHeaders,
    sealCustomHeaders,
  }: CustomHeaders,
  UpdateWebhook: typeof import("@resolay/schema").UpdateWebhook,
): HeaderCases {
  const key = Buffer.alloc(32, 7) as SecretKey;
  const name = "Authorization";
  const storedValue = "stored-token";
  const requestedValue = "requested-token";
  const stored: Record<Binding, StoredCustomHeader[]> = {
    none: [],
    alpha: sealCustomHeaders(key, destinationUrls.alpha, [
      { name, value: storedValue },
    ]),
    beta: sealCustomHeaders(key, destinationUrls.beta, [
      { name, value: storedValue },
    ]),
  };
  const opened = (customHeaders: StoredCustomHeader[], url: Destination) =>
    openCustomHeaders(key, { url: destinationUrls[url], customHeaders });
  const written = (customHeaders: StoredCustomHeader[]): HeaderWrite => {
    if (customHeaders.length === 0) return "none";
    const openings = destinations.flatMap((url) => {
      const value = opened(customHeaders, url)?.[name];
      return value === undefined ? [] : [{ boundTo: url, value }];
    });
    const [opening] = openings;
    if (openings.length !== 1 || !opening)
      throw new Error(
        `Written headers open for ${openings.length} destinations`,
      );
    if (opening.value === storedValue)
      return { boundTo: opening.boundTo, source: "stored" };
    if (opening.value === requestedValue)
      return { boundTo: opening.boundTo, source: "request" };
    throw new Error(`Unexpected header value ${opening.value}`);
  };
  const opens: Record<string, HeaderOpen> = {};
  const writes: Record<string, HeaderWrite> = {};
  for (const url of destinations) {
    for (const binding of ["none", ...destinations] as Binding[]) {
      const customHeaders = stored[binding];
      const result = opened(customHeaders, url);
      const expected = binding === "none" ? {} : { [name]: storedValue };
      if (
        result !== null &&
        JSON.stringify(result) !== JSON.stringify(expected)
      )
        throw new Error(`Unexpected opened headers ${JSON.stringify(result)}`);
      opens[`${url}/${binding}`] =
        result === null ? "refused" : binding === "none" ? "empty" : "opened";
      for (const requestUrl of ["omitted", ...destinations] as UrlField[]) {
        for (const headers of ["omitted", "set", "clear"] as HeadersField[]) {
          const change = {
            url:
              requestUrl === "omitted"
                ? undefined
                : destinationUrls[requestUrl],
            customHeaders:
              headers === "omitted"
                ? undefined
                : headers === "set"
                  ? [{ name, value: requestedValue }]
                  : [],
          };
          const stored = { url: destinationUrls[url], customHeaders };
          const refusal = UpdateWebhook.safeParse(change);
          let result: HeaderWrite;
          try {
            result = written(customHeadersAfter(key, stored, change));
          } catch (error) {
            if (!(error instanceof CustomHeadersWithoutUrl)) throw error;
            result = "rejected";
          }
          if (refusal.success === (result === "rejected"))
            throw new Error(
              `The request schema and the write rule disagree on ${requestUrl}/${headers}`,
            );
          writes[`${url}/${binding}/${requestUrl}/${headers}`] = result;
        }
      }
    }
  }
  return { writes, opens };
}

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
      customHeaders,
      { UpdateWebhook },
    ] = await Promise.all([
      import("../apps/server/src/domain/tasks.ts"),
      import("../apps/server/src/domain/dependencies.ts"),
      import("../apps/server/src/events/custom-headers.ts"),
      import("@resolay/schema"),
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
      const departure = name === "left" || name === "deactivated";
      const target = departure ? 0 : targets[name as keyof typeof targets];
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
                { kind: "update", task },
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
              { kind: "update", task },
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
    return {
      taskWrites,
      payloads,
      graph: { dependency, parent },
      webhookHeaders: headerCases(customHeaders, UpdateWebhook),
    };
  } finally {
    hook.deregister();
  }
}
