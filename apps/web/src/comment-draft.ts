import type { ActorId, TaskId } from "@resolay/schema";

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

type StoredDrafts = {
  userId: string;
  drafts: Record<string, string>;
};

const storageKey = "resolay-comment-drafts";

function defaultStorage(): DraftStorage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function remove(storage: DraftStorage | null): void {
  try {
    storage?.removeItem(storageKey);
  } catch {}
}

function read(storage: DraftStorage | null): StoredDrafts | null {
  let raw: string | null;
  try {
    raw = storage?.getItem(storageKey) ?? null;
  } catch {
    return null;
  }
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof (parsed as { userId?: unknown }).userId !== "string"
    ) {
      remove(storage);
      return null;
    }
    const entries = (parsed as { drafts?: unknown }).drafts;
    if (
      typeof entries !== "object" ||
      entries === null ||
      Array.isArray(entries)
    ) {
      remove(storage);
      return null;
    }
    const drafts: Record<string, string> = {};
    for (const [key, value] of Object.entries(entries)) {
      if (typeof value === "string") drafts[key] = value;
    }
    return { userId: (parsed as { userId: string }).userId, drafts };
  } catch {
    remove(storage);
    return null;
  }
}

function write(storage: DraftStorage | null, stored: StoredDrafts): void {
  if (Object.keys(stored.drafts).length === 0) {
    remove(storage);
    return;
  }
  try {
    storage?.setItem(storageKey, JSON.stringify(stored));
  } catch {}
}

export function keptCommentDraft(
  userId: ActorId,
  taskId: TaskId,
  storage: DraftStorage | null = defaultStorage(),
): string {
  const stored = read(storage);
  if (stored === null) return "";
  if (stored.userId !== userId) {
    remove(storage);
    return "";
  }
  return Object.hasOwn(stored.drafts, taskId)
    ? (stored.drafts[taskId] ?? "")
    : "";
}

export function keepCommentDraft(
  userId: ActorId,
  taskId: TaskId,
  text: string,
  storage: DraftStorage | null = defaultStorage(),
): void {
  const stored = read(storage);
  const drafts = stored?.userId === userId ? { ...stored.drafts } : {};
  if (text.trim() === "") delete drafts[taskId];
  else drafts[taskId] = text;
  write(storage, { userId, drafts });
}

export function forgetCommentDrafts(
  keepForUserId?: string,
  storage: DraftStorage | null = defaultStorage(),
): void {
  if (keepForUserId === undefined) {
    remove(storage);
    return;
  }
  const stored = read(storage);
  if (stored !== null && stored.userId !== keepForUserId) remove(storage);
}
