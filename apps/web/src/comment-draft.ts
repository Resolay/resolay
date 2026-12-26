import type { ActorId, CommentId, TaskChangeId, TaskId } from "@resolay/schema";

export type DraftSlot =
  | TaskId
  | `${TaskId}/${CommentId | `${CommentId}/edit` | `${TaskChangeId}/give` | "to" | "back"}`;

type Draft = string | [text: string, detail: string];
type Stored = { userId: string; drafts: Record<string, string> };
const key = "resolay-comment-drafts";

function read(): Stored | null {
  try {
    const raw = globalThis.sessionStorage?.getItem(key);
    return raw ? (JSON.parse(raw) as Stored) : null;
  } catch {
    return null;
  }
}

function write(stored: Stored | null): void {
  try {
    if (!stored || Object.keys(stored.drafts).length === 0)
      globalThis.sessionStorage?.removeItem(key);
    else globalThis.sessionStorage?.setItem(key, JSON.stringify(stored));
  } catch {}
}

function draftsOf(user: ActorId): Record<string, string> {
  const stored = read();
  if (stored?.userId === user) return stored.drafts;
  if (stored) write(null);
  return {};
}

export function keptCommentDraft(user: ActorId, slot: DraftSlot): string {
  return draftsOf(user)[slot] ?? "";
}

export const keptDetail = (user: ActorId, slot: DraftSlot) =>
  draftsOf(user)[`recipient/${slot}`] ?? "";
export function keptTaskDrafts(user: ActorId, task: TaskId) {
  return Object.entries(draftsOf(user)).filter(([slot]) =>
    slot.startsWith(task),
  );
}

export function keepCommentDraft(user: ActorId, slot: DraftSlot, draft: Draft) {
  const [text, detail] = typeof draft === "string" ? [draft] : draft;
  const drafts = { ...draftsOf(user) };
  if (detail && text.trim()) drafts[`recipient/${slot}`] = detail;
  else delete drafts[`recipient/${slot}`];
  if (text.trim() === "") delete drafts[slot];
  else drafts[slot] = text;
  write({ userId: user, drafts });
}

export function restoreCommentDraft(
  user: ActorId,
  slot: DraftSlot,
  text: string,
) {
  if (keptCommentDraft(user, slot) === "") keepCommentDraft(user, slot, text);
}

export function forgetCommentDrafts(keepForUserId?: string): void {
  if (!keepForUserId || read()?.userId !== keepForUserId) write(null);
}
