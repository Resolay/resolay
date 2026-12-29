import {
  type ActorId,
  type CreateOutcomeUpdate,
  type EditOutcomeUpdate,
  type OutcomeId,
  type OutcomeNoticeKind,
  OutcomeUpdate,
  type OutcomeUpdateId,
  PageQuery,
  type ReactionSummary,
  type SetReaction,
} from "@resolay/schema";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { mentionedHandles } from "../domain/tasks.ts";
import type { Refusable } from "../events/log.ts";
import type { Caller } from "../http/caller.ts";
import { decodeCursor, pageOf } from "../http/pagination.ts";
import { validationProblem } from "../http/problem.ts";
import {
  type Database,
  one,
  readSnapshot,
  type Transaction,
} from "./client.ts";
import { canReadOutcome } from "./outcome-visibility.ts";
import {
  callerInSnapshot,
  lockOutcomeWrite,
  participatingTeams,
} from "./outcomes.ts";
import { projectFor } from "./projects.ts";
import { reactionsForOutcomeUpdates, toggleReaction } from "./reactions.ts";
import {
  actor,
  appUser,
  outcomeNotice,
  project,
  reaction,
  outcomeUpdate as update,
} from "./schema.ts";
import { resolveMentions } from "./tasks.ts";

function shown(
  row: typeof update.$inferSelect,
  reactions: ReactionSummary[] = [],
) {
  return OutcomeUpdate.parse({
    ...row,
    createdAt: row.createdAt.toISOString(),
    editedAt: row.editedAt?.toISOString() ?? null,
    reactions,
  });
}

export function listOutcomeUpdates(
  db: Database,
  authenticated: Caller,
  id: OutcomeId,
  query: unknown,
) {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller || !(await participatingTeams(tx, caller, id)).size)
      return null;
    const parsed = PageQuery.safeParse(query);
    if (!parsed.success) return validationProblem("query", parsed.error);
    const { cursor, limit } = parsed.data;
    const start = decodeCursor(cursor);
    if (!start.valid) return start;
    const rows = await tx
      .select()
      .from(update)
      .where(
        and(
          eq(update.outcomeId, id),
          isNull(update.deletedAt),
          start.after
            ? sql`(${update.createdAt}, ${update.id}) < (
                select created_at, id from outcome_update
                where outcome_id = ${id} and id = ${start.after}
              )`
            : undefined,
        ),
      )
      .orderBy(desc(update.createdAt), desc(update.id))
      .limit(limit + 1);
    const reactions = await reactionsForOutcomeUpdates(
      tx,
      rows.slice(0, limit).map((row) => row.id),
      caller.actor.id,
    );
    return pageOf(rows, limit, (row) =>
      shown(row, reactions.get(row.id) ?? []),
    );
  }, readSnapshot);
}

type AccessRefusal = { problem: "not-found" | "outcome-archived" };

async function writable(tx: Transaction, authenticated: Caller, id: OutcomeId) {
  const access = await lockOutcomeWrite(tx, authenticated, { id });
  if (!access?.row) return { refusal: { problem: "not-found" } } as const;
  if (access.row.archivedAt)
    return { refusal: { problem: "outcome-archived" } } as const;
  return {
    caller: access.caller,
    lead: access.row.leadTeamId,
    leadId: access.row.leadId,
  };
}

async function notifyOutcomeUpdate(
  tx: Transaction,
  row: typeof update.$inferSelect,
  leadId: ActorId | null,
  previousBody?: string,
) {
  const earlier =
    previousBody !== undefined ? new Set(mentionedHandles(previousBody)) : null;
  const targets = new Map<ActorId, OutcomeNoticeKind>(
    [...(await resolveMentions(tx, row.body))]
      .filter(([h, u]) => u !== row.authorId && !earlier?.has(h))
      .map(([, u]) => [u, "mention"]),
  );
  if (!earlier && leadId && leadId !== row.authorId && !targets.has(leadId))
    targets.set(leadId, "posted");
  if (!targets.size) return;
  const pairs = [...targets].map(([u, k]) => sql`(${u}::uuid, ${k}::text)`);
  await tx.execute(sql`
    INSERT INTO ${outcomeNotice} (user_id, outcome_update_id, kind)
    SELECT c.user_id, ${row.id}, c.kind FROM (VALUES ${sql.join(pairs, sql`, `)}) AS c(user_id, kind)
    JOIN ${appUser} u ON u.actor_id = c.user_id
    JOIN ${actor} a ON a.id = u.actor_id AND a.deactivated_at IS NULL
    WHERE ${canReadOutcome({ account: sql`u.actor_id`, visits: true }, row.outcomeId)}
    ON CONFLICT (user_id, outcome_update_id) DO UPDATE
    SET id = uuidv7(), kind = 'mention', read_at = NULL, archived_at = NULL, created_at = clock_timestamp()
    WHERE ${outcomeNotice.kind} = 'posted'`);
}

function current(id: OutcomeId, updateId: OutcomeUpdateId) {
  return and(
    eq(update.outcomeId, id),
    eq(update.id, updateId),
    isNull(update.deletedAt),
  );
}

export async function postOutcomeUpdate(
  tx: Transaction,
  authenticated: Caller,
  id: OutcomeId,
  fields: CreateOutcomeUpdate | Pick<OutcomeUpdate, "id">,
): Promise<Refusable<OutcomeUpdate, AccessRefusal>> {
  const access = await writable(tx, authenticated, id);
  if (access.refusal) return { refusal: access.refusal };
  const [row] =
    "id" in fields
      ? await tx.select().from(update).where(current(id, fields.id))
      : await tx
          .insert(update)
          .values({
            outcomeId: id,
            authorId: access.caller.actor.id,
            ...fields,
          })
          .returning();
  if (!row) return { refusal: { problem: "not-found" } };
  if (!("id" in fields)) await notifyOutcomeUpdate(tx, row, access.leadId);
  const reactions =
    "id" in fields
      ? ((
          await reactionsForOutcomeUpdates(tx, [row.id], access.caller.actor.id)
        ).get(row.id) ?? [])
      : [];
  return { result: shown(row, reactions), events: [] };
}

export type UpdateRefusal =
  | AccessRefusal
  | { problem: "forbidden" }
  | { problem: "precondition-failed"; version: number };

export async function changeOutcomeUpdate(
  tx: Transaction,
  authenticated: Caller,
  { id, updateId }: { id: OutcomeId; updateId: OutcomeUpdateId },
  version: number,
  patch: EditOutcomeUpdate | null,
  now: Date,
): Promise<Refusable<OutcomeUpdate, UpdateRefusal>> {
  const access = await writable(tx, authenticated, id);
  if (access.refusal) return { refusal: access.refusal };
  const [row] = await tx.select().from(update).where(current(id, updateId));
  if (!row) return { refusal: { problem: "not-found" } };
  const { caller, lead } = access;
  if (row.authorId !== caller.actor.id) {
    if (patch || caller.actor.kind !== "human")
      return { refusal: { problem: "forbidden" } };
    const manager = await projectFor(
      tx,
      caller,
      eq(project.id, lead),
      "manage",
    );
    if ("problem" in manager) return { refusal: { problem: "forbidden" } };
  }
  if (row.version !== version)
    return {
      refusal: { problem: "precondition-failed", version: row.version },
    };
  const fields = patch ? { ...patch, editedAt: now } : { deletedAt: now };
  const changed = one(
    await tx
      .update(update)
      .set({ ...fields, version: row.version + 1 })
      .where(eq(update.id, row.id))
      .returning(),
  );
  if (!patch) {
    await tx.delete(reaction).where(eq(reaction.outcomeUpdateId, row.id));
    return { result: shown(changed), events: [] };
  }
  if (patch.body !== undefined)
    await notifyOutcomeUpdate(tx, changed, access.leadId, row.body);
  const reactions =
    (await reactionsForOutcomeUpdates(tx, [row.id], caller.actor.id)).get(
      row.id,
    ) ?? [];
  return { result: shown(changed, reactions), events: [] };
}

export async function setOutcomeUpdateReaction(
  tx: Transaction,
  authenticated: Caller,
  { id, updateId }: { id: OutcomeId; updateId: OutcomeUpdateId },
  request: SetReaction,
): Promise<Refusable<OutcomeUpdate, AccessRefusal>> {
  const access = await writable(tx, authenticated, id);
  if (access.refusal) return { refusal: access.refusal };
  const [row] = await tx
    .select()
    .from(update)
    .where(current(id, updateId))
    .for("share");
  if (!row) return { refusal: { problem: "not-found" } };
  const actorId = access.caller.actor.id;
  await toggleReaction(tx, { outcomeUpdateId: updateId }, actorId, request);
  const reactions =
    (await reactionsForOutcomeUpdates(tx, [updateId], actorId)).get(updateId) ??
    [];
  return { result: shown(row, reactions), events: [] };
}
