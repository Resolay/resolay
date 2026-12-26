import type { ActorId, CommentId, TaskId } from "@resolay/schema";

export type DraftSlot =
  | TaskId
  | `${TaskId}/${CommentId | `${CommentId}/edit` | "to" | "back"}`;

type Draft = string | [text: string, detail: string];
type Stored = { userId: string; drafts: Record<string, string> };
const key = "resolay-comment-drafts";
let loaded: {
  storage: Storage;
  user: string;
  drafts: Record<string, string>;
} | null = null;

function currentStorage(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function read(storage: Storage | null): {
  ok: boolean;
  stored: Stored | null;
} {
  if (!storage) return { ok: false, stored: null };
  try {
    const raw = storage.getItem(key);
    return { ok: true, stored: raw ? (JSON.parse(raw) as Stored) : null };
  } catch {
    return { ok: false, stored: null };
  }
}

function write(storage: Storage | null, stored: Stored | null): void {
  loaded = null;
  if (!storage) return;
  try {
    if (!stored || Object.keys(stored.drafts).length === 0)
      storage.removeItem(key);
    else {
      storage.setItem(key, JSON.stringify(stored));
      loaded = { storage, user: stored.userId, drafts: stored.drafts };
    }
  } catch {}
}

function draftsOf(user: string): Record<string, string> {
  const storage = currentStorage();
  if (storage && loaded?.storage === storage && loaded.user === user)
    return loaded.drafts;
  const { ok, stored } = read(storage);
  if (stored?.userId === user) {
    if (storage && ok) loaded = { storage, user, drafts: stored.drafts };
    return stored.drafts;
  }
  if (stored) write(storage, null);
  const drafts = {};
  if (storage && ok) loaded = { storage, user, drafts };
  return drafts;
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
  write(currentStorage(), { userId: user, drafts });
}

export function restoreCommentDraft(
  user: ActorId,
  slot: DraftSlot,
  text: string,
) {
  if (keptCommentDraft(user, slot) === "") keepCommentDraft(user, slot, text);
}

export function forgetCommentDrafts(keepForUserId?: string): void {
  if (keepForUserId) draftsOf(keepForUserId);
  else write(currentStorage(), null);
}
