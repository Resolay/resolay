import {
  ActivityActor,
  type ActivityEntry,
  type ActivityKind,
  type ActivityPage,
  type ActivityQuery,
  ActivityStatus,
  ActorId,
  activityExcerptLength,
  type CommentId,
  type OutcomeId,
  type ProjectId,
  type StatusId,
  TaskChanges,
  type TaskId,
  TaskIdentifier,
  type ValidationIssue,
} from "@resolay/schema";
import { and, eq, inArray, or, type SQL, sql } from "drizzle-orm";
import MarkdownIt from "markdown-it";
import { z } from "zod";
import type { Reader } from "../auth/scopes.ts";
import type { Caller } from "../http/caller.ts";
import { decodeCursor, unknownCursor } from "../http/pagination.ts";
import { type Database, readSnapshot, type Transaction } from "./client.ts";
import {
  type OutcomeVisibility,
  outcomeVisibility,
  showChangeOutcome,
} from "./outcome-visibility.ts";
import { readsTeam } from "./projects.ts";
import {
  actor,
  comment,
  outcome,
  project,
  status,
  task,
  taskChange,
} from "./schema.ts";

type Cursor = { at: string; id: string };
type Row = {
  id: string;
  at: string;
  kind: ActivityEntry["kind"];
  task_id: TaskId;
  actor_id: ActorId;
  project_id: ProjectId;
  identifier: string;
  title: string;
  changes: TaskChanges | null;
  comment_id: CommentId | null;
  parent_id: CommentId | null;
  comment_type: "comment" | "agent_progress" | null;
  body: string | null;
};

const storedInstant = z.iso
  .datetime()
  .refine(
    (at) =>
      !at.startsWith("0000-") && /T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(at),
  );
const parsedLength = 800;
const tableTokenLimit = 2_000;
const quoteLineLimit = 1_000;
const commentOrTag =
  /<!--[\s\S]*?-->|<\/?[a-z][a-z0-9-]*(?:\s+[a-z_:][\w:.-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/iy;
const markdown = new MarkdownIt({ maxNesting: 20 });
markdown.inline.ruler.at("html_inline", (state) => {
  if (state.src[state.pos] !== "<") return false;
  commentOrTag.lastIndex = state.pos;
  if (!commentOrTag.test(state.src)) return false;
  state.pos = commentOrTag.lastIndex;
  return true;
});
markdown.block.ruler.push(
  "end_table_or_quote",
  ({ parentType, tokens, env }, _line, _end, silent) => {
    if (!silent) return false;
    if (parentType === "table") return tokens.length > tableTokenLimit;
    if (parentType !== "blockquote") return false;
    const quoteLines = Number(env.quoteLines ?? 0) + 1;
    env.quoteLines = quoteLines;
    return quoteLines > quoteLineLimit;
  },
  { alt: ["blockquote"] },
);
type Token = ReturnType<typeof markdown.parse>[number];
const statusChanged = sql`${taskChange.changes} ? 'statusId'`;
const assignmentChanged = sql`${taskChange.changes} ?| array['assigneeId', 'delegateId']`;
const creationChange = sql`${taskChange.changes} -> 'title' -> 'from'`;
const changeKinds: Partial<Record<ActivityKind, SQL>> = {
  status: statusChanged,
  assignment: assignmentChanged,
  other: sql`not (${statusChanged} or ${assignmentChanged})`,
};

function inlineText(token: Token): string {
  switch (token.type) {
    case "softbreak":
    case "hardbreak":
      return " ";
    case "text":
    case "code_inline":
      return token.content;
    case "image":
      return token.children?.map(inlineText).join("") ?? "";
    default:
      return "";
  }
}

function blockText(token: Token): string {
  switch (token.type) {
    case "inline":
      return token.children?.map(inlineText).join("") ?? "";
    case "fence":
    case "code_block":
      return token.content;
    default:
      return "";
  }
}

const cutMarker =
  /!?\[|(?<![\p{L}\p{N}])_+(?=\S|$)|\*+(?=\S|$)|~~+(?=\S|$)|`+/gu;
const join = (list: readonly Token[]) => list.map(inlineText).join("");
const clean = (s: string) => s.replace(/\s+/gu, " ").trim();

function cutInline(list: readonly Token[]): [string, string] | null {
  for (const [i, { type, level, content }] of list.entries()) {
    if (type !== "text" || level > 0) continue;
    for (const { 0: mark, index: at } of content.matchAll(cutMarker)) {
      const rest = content.slice(at + mark.length) + join(list.slice(i + 1));
      const close = mark.endsWith("[") ? rest.indexOf("]") : -1;
      if (close !== -1 && !/^[([]?$/.test(rest[close + 1] ?? "")) continue;
      const kept = join(list.slice(0, i)) + content.slice(0, at);
      return [kept, close === -1 ? rest : rest.slice(0, close)];
    }
  }
  return null;
}

export function excerpt(body: string): string {
  const start = [...body.slice(0, 2 * parsedLength)]
    .slice(0, parsedLength)
    .join("");
  const tokens = markdown.parse(start, {});
  const last =
    start.length < body.length ? tokens.findLast((t) => t.nesting >= 0) : null;
  const cut = last?.children ? cutInline(last.children) : null;
  const parts = tokens.map((t) => (t === last && cut ? cut[0] : blockText(t)));
  const text = clean(parts.join(" ")) || clean(cut?.[1] ?? "");
  const points = [...text];
  return start.length === body.length && points.length <= activityExcerptLength
    ? text
    : `${points.slice(0, activityExcerptLength - 1).join("")}…`;
}

async function activityRows(
  tx: Transaction,
  reader: Reader,
  { actorId, kind, joined, limit }: ActivityQuery,
  after: Cursor | null,
): Promise<Row[]> {
  const matchesActor = (
    column: typeof taskChange.actorId | typeof comment.authorId,
  ) => (actorId === undefined ? undefined : eq(column, actorId));
  const allowed = readsTeam(reader, task.projectId, joined ? "joined" : "read");
  const changeActor = matchesActor(taskChange.actorId);
  const selectedChanges =
    kind === undefined
      ? sql`true`
      : (or(...kind.map((value) => changeKinds[value])) ?? sql`false`);
  const selectCreation = kind === undefined || kind.includes("created");
  const selectComment = kind === undefined || kind.includes("comment");
  const cursor = after
    ? sql`(at, id) < (${after.at}::timestamptz, ${after.id}::uuid)`
    : sql`true`;

  const result = await tx.execute<Row>(sql`
    with entries as (
      select ${taskChange.id} as id, ${taskChange.createdAt} as at, 'created' as kind,
        ${task.id} as task_id, ${taskChange.actorId} as actor_id, null::jsonb as changes,
        ${comment.id} as comment_id, null::uuid as parent_id, null::text as comment_type,
        ${comment.body} as body
      from ${taskChange}
      join ${task} on ${task.id} = ${taskChange.taskId}
      left join ${comment} on ${comment.changeId} = ${taskChange.id}
        and ${comment.deletedAt} is null
      where ${and(allowed, changeActor, sql`${creationChange} = 'null'::jsonb`, sql`${selectCreation}`)}
      union all
      select ${taskChange.id}, ${taskChange.createdAt}, 'change',
        ${task.id}, ${taskChange.actorId}, ${taskChange.changes},
        ${comment.id}, null::uuid, null::text, ${comment.body}
      from ${taskChange}
      join ${task} on ${task.id} = ${taskChange.taskId}
      left join ${comment} on ${comment.changeId} = ${taskChange.id}
        and ${comment.deletedAt} is null
      where ${and(allowed, changeActor, sql`${creationChange} is distinct from 'null'::jsonb`, selectedChanges)}
      union all
      select ${comment.id}, ${comment.createdAt}, 'comment',
        ${task.id}, ${comment.authorId}, null::jsonb,
        ${comment.id}, ${comment.parentId}, ${comment.type}::text, ${comment.body}
      from ${comment}
      join ${task} on ${task.id} = ${comment.taskId}
      where ${and(allowed, matchesActor(comment.authorId), sql`${selectComment}`)}
        and ${comment.type} <> 'handoff' and ${comment.deletedAt} is null
    ), page as (
      select * from entries where ${cursor}
      order by at desc, id desc limit ${limit + 1}
    )
    select page.id, to_char(page.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at,
      page.kind, page.task_id, page.actor_id, page.changes, page.comment_id, page.parent_id,
      page.comment_type, page.body, ${task.projectId} as project_id,
      ${project.key} || '-' || ${task.number} as identifier, ${task.title}
    from page
    join ${task} on ${task.id} = page.task_id
    join ${project} on ${project.id} = ${task.projectId}
    order by page.at desc, page.id desc
  `);
  return result.rows;
}

async function actorsOf(tx: Transaction, rows: readonly Row[]) {
  const ids = new Set<ActorId>();
  for (const row of rows) {
    ids.add(row.actor_id);
    for (const change of [row.changes?.assigneeId, row.changes?.delegateId]) {
      if (change?.from) ids.add(change.from);
      if (change?.to) ids.add(change.to);
    }
  }
  const found = await tx
    .select({
      id: actor.id,
      kind: actor.kind,
      handle: actor.handle,
      name: actor.displayName,
      active: sql<boolean>`${actor.deactivatedAt} is null`,
    })
    .from(actor)
    .where(inArray(actor.id, [...ids]));
  return new Map(
    found.map(({ id, kind, handle, name, active }) => [
      ActorId.parse(id),
      {
        summary: ActivityActor.parse({
          id,
          kind,
          name,
          ...(kind === "system" ? {} : { handle }),
        }),
        active,
      },
    ]),
  );
}

async function statusesOf(
  tx: Transaction,
  reader: Reader,
  rows: readonly Row[],
) {
  const ids = new Set<StatusId>();
  for (const { changes } of rows) {
    if (changes?.statusId?.from) ids.add(changes.statusId.from);
    if (changes?.statusId?.to) ids.add(changes.statusId.to);
  }
  if (ids.size === 0) return new Map<StatusId, ActivityStatus>();
  const found = await tx
    .select({
      id: status.id,
      name: status.name,
      type: status.type,
      color: status.color,
    })
    .from(status)
    .where(
      and(inArray(status.id, [...ids]), readsTeam(reader, status.projectId)),
    );
  return new Map(found.map((row) => [row.id, ActivityStatus.parse(row)]));
}

async function withOutcomeNames(tx: Transaction, entries: ActivityEntry[]) {
  const ids = new Set<OutcomeId>();
  for (const entry of entries) {
    if (entry.kind !== "change") continue;
    const link = entry.changes.outcomeId;
    if (link?.from) ids.add(link.from);
    if (link?.to) ids.add(link.to);
  }
  const found = ids.size
    ? await tx
        .select({ id: outcome.id, name: outcome.name })
        .from(outcome)
        .where(inArray(outcome.id, [...ids]))
    : [];
  const names = new Map(found.map((row) => [row.id, row]));
  const side = (id: OutcomeId | null) =>
    id === null ? null : (names.get(id) ?? null);
  return entries.map((entry) => {
    if (entry.kind !== "change" || !entry.changes.outcomeId) return entry;
    const { from, to } = entry.changes.outcomeId;
    return { ...entry, outcome: { from: side(from), to: side(to) } };
  });
}

function toEntry(
  row: Row,
  actors: Awaited<ReturnType<typeof actorsOf>>,
  statuses: Awaited<ReturnType<typeof statusesOf>>,
  visibleOutcome: OutcomeVisibility | undefined,
): ActivityEntry {
  const author = actors.get(row.actor_id)?.summary;
  if (author === undefined) throw new Error("Activity entry has no actor");
  const common = {
    id: row.id,
    at: row.at,
    actor: author,
    task: {
      id: row.task_id,
      identifier: TaskIdentifier.parse(row.identifier),
      title: row.title,
      projectId: row.project_id,
    },
  };
  if (row.kind === "comment") {
    if (
      row.comment_id === null ||
      row.comment_type === null ||
      row.body === null
    ) {
      throw new Error("Activity entry has no discussion comment");
    }
    return {
      ...common,
      kind: "comment",
      commentId: row.comment_id,
      commentType: row.comment_type,
      parentId: row.parent_id,
      excerpt: excerpt(row.body),
    };
  }
  const handoff =
    row.comment_id !== null && row.body !== null
      ? { id: row.comment_id, excerpt: excerpt(row.body) }
      : null;
  if (row.kind === "created") return { ...common, kind: "created", handoff };
  const stored = { changes: TaskChanges.parse(row.changes) };
  const { changes } = visibleOutcome
    ? showChangeOutcome(stored, visibleOutcome)
    : stored;
  const assignment = ({
    from,
    to,
  }: {
    from: ActorId | null;
    to: ActorId | null;
  }) => {
    const activeActor = (id: ActorId | null) => {
      const found = id === null ? undefined : actors.get(id);
      return found?.active ? found.summary : null;
    };
    return { from: activeActor(from), to: activeActor(to) };
  };
  return {
    ...common,
    kind: "change",
    changes,
    handoff,
    ...(changes.statusId && {
      status: {
        from:
          changes.statusId.from === null
            ? null
            : (statuses.get(changes.statusId.from) ?? null),
        to: statuses.get(changes.statusId.to) ?? null,
      },
    }),
    ...(changes.assigneeId && { assignee: assignment(changes.assigneeId) }),
    ...(changes.delegateId && { delegate: assignment(changes.delegateId) }),
  };
}

export async function listActivity(
  db: Database,
  caller: Caller,
  query: ActivityQuery,
): Promise<ActivityPage | { errors: ValidationIssue[] }> {
  const reader = caller.actor;
  const scope = `${reader.id} ${query.actorId?.toLowerCase() ?? "-"} ${query.kind?.toSorted().join(",") ?? "-"}${query.joined ? " joined" : ""}`;
  const start = decodeCursor(query.cursor, /^\S+ \S+ \S+ \S+ \S+( joined)?$/);
  if (!start.valid) return { errors: start.errors };
  let after: Cursor | null = null;
  if (start.after !== null) {
    const [at, id, ...cursorScope] = start.after.split(" ");
    if (
      !at ||
      !id ||
      !storedInstant.safeParse(at).success ||
      !z.uuid().safeParse(id).success ||
      cursorScope.join(" ") !== scope
    ) {
      return { errors: [unknownCursor] };
    }
    after = { at, id };
  }
  return db.transaction(async (tx) => {
    const rows = await activityRows(tx, caller, query, after);
    if (rows.length === 0) return { data: [], nextCursor: null };
    const shown = rows.slice(0, query.limit);
    const actors = await actorsOf(tx, shown);
    const statuses = await statusesOf(tx, caller, shown);
    const visibleOutcome = shown.some((row) => row.changes?.outcomeId)
      ? await outcomeVisibility(tx, caller)
      : undefined;
    const entries = shown.map((row) =>
      toEntry(row, actors, statuses, visibleOutcome),
    );
    const last = shown.at(-1);
    return {
      data: await withOutcomeNames(tx, entries),
      nextCursor:
        last && rows.length > query.limit
          ? Buffer.from(`${last.at} ${last.id} ${scope}`).toString("base64url")
          : null,
    };
  }, readSnapshot);
}
