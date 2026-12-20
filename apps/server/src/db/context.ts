import {
  type ContextBundle,
  contextCapBytes,
  type GraphNode,
  type TaskId,
} from "@resolay/schema";
import { asc, eq } from "drizzle-orm";
import type { NewEvent } from "../events/log.ts";
import { one, type Transaction } from "./client.ts";
import { summaries } from "./graph.ts";
import { dependency, project, task, workspace } from "./schema.ts";
import { taskById } from "./tasks.ts";
import { changeItemsOf, latestDiscussion } from "./timeline.ts";

const fits = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value)) <= contextCapBytes;

type Description = { characters: string[]; replace: (text: string) => void };

function descriptionsOf({ task, relayTrail }: ContextBundle): Description[] {
  const changed = relayTrail.flatMap(({ change }) => {
    const { description } = change.changes;
    if (!description) return [];
    const { from, to } = description;
    const before: Description[] =
      from === null
        ? []
        : [
            {
              characters: [...from],
              replace: (text) => {
                description.from = text;
              },
            },
          ];
    return [
      ...before,
      {
        characters: [...to],
        replace: (text: string) => {
          description.to = text;
        },
      },
    ];
  });
  return [
    {
      characters: [...task.description],
      replace: (text) => {
        task.description = text;
      },
    },
    ...changed,
  ];
}

function shortenDescriptions(bundle: ContextBundle): void {
  const descriptions = descriptionsOf(bundle);
  const cutTo = (length: number) => {
    for (const { characters, replace } of descriptions) {
      replace(characters.slice(0, length).join(""));
    }
  };
  let low = 0;
  let high = Math.max(
    ...descriptions.map(({ characters }) => characters.length),
  );
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    cutTo(middle);
    if (fits(bundle)) low = middle;
    else high = middle - 1;
  }
  cutTo(low);
}

export function capContext(bundle: ContextBundle): ContextBundle {
  if (fits(bundle)) return bundle;
  bundle.truncated = true;
  for (const type of ["agent_progress", "comment"] as const) {
    while (!fits(bundle)) {
      const oldest = bundle.comments.findIndex((each) => each.type === type);
      if (oldest < 0) break;
      bundle.comments.splice(oldest, 1);
    }
  }
  if (!fits(bundle)) shortenDescriptions(bundle);
  for (const item of bundle.relayTrail) {
    if (fits(bundle)) break;
    item.handoff = null;
  }
  return bundle;
}

export async function contextBundle(
  tx: Transaction,
  taskId: TaskId,
): Promise<ContextBundle> {
  const current = await taskById(tx, taskId);
  const children = await tx
    .select({ id: task.id })
    .from(task)
    .where(eq(task.parentId, taskId))
    .orderBy(asc(task.id));
  const blockers = await tx
    .select({ id: dependency.blockerId })
    .from(dependency)
    .where(eq(dependency.blockedId, taskId))
    .orderBy(asc(dependency.blockerId));
  const blocking = await tx
    .select({ id: dependency.blockedId })
    .from(dependency)
    .where(eq(dependency.blockerId, taskId))
    .orderBy(asc(dependency.blockedId));
  const neighbors = await summaries(tx, [
    ...(current.parentId ? [current.parentId] : []),
    ...[...children, ...blockers, ...blocking].map((row) => row.id),
  ]);
  const nodes = (rows: readonly { id: TaskId }[]) =>
    rows.flatMap((row): GraphNode[] => {
      const node = neighbors.get(row.id);
      return node ? [node] : [];
    });
  const guidance = one(
    await tx
      .select({
        workspace: workspace.agentGuidance,
        project: project.agentGuidance,
      })
      .from(workspace)
      .innerJoin(project, eq(project.id, current.projectId)),
  );
  return capContext({
    task: { ...current, teamId: current.projectId },
    relayTrail: await changeItemsOf(tx, taskId, true),
    graph: {
      parent: (current.parentId && neighbors.get(current.parentId)) ?? null,
      children: nodes(children),
      blockers: nodes(blockers),
      blocking: nodes(blocking),
    },
    comments: await latestDiscussion(tx, taskId),
    guidance,
    truncated: false,
  });
}

const carriesContext = (event: NewEvent) =>
  event.type === "task.assigned" ||
  event.type === "task.delegated" ||
  (event.type === "comment.created" && event.data.mentions.length > 0);

export async function withContexts(
  tx: Transaction,
  events: readonly NewEvent[],
): Promise<NewEvent[]> {
  const bundles = new Map<TaskId, Promise<ContextBundle>>();
  const contextOf = (taskId: TaskId) => {
    const known = bundles.get(taskId);
    if (known) return known;
    const bundle = contextBundle(tx, taskId);
    bundles.set(taskId, bundle);
    return bundle;
  };
  const enriched: NewEvent[] = [];
  for (const event of events) {
    enriched.push(
      event.taskId && carriesContext(event)
        ? ({
            ...event,
            data: { ...event.data, context: await contextOf(event.taskId) },
          } as NewEvent)
        : event,
    );
  }
  return enriched;
}
