import type { ActorId, TaskId } from "@resolay/schema";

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

export function keptCommentDraft(user: ActorId, task: TaskId): string {
  const stored = read();
  if (!stored) return "";
  if (stored.userId === user) return stored.drafts[task] ?? "";
  write(null);
  return "";
}

export function keepCommentDraft(user: ActorId, task: TaskId, text: string) {
  const stored = read();
  const drafts = stored?.userId === user ? { ...stored.drafts } : {};
  if (text.trim() === "") delete drafts[task];
  else drafts[task] = text;
  write({ userId: user, drafts });
}

export function forgetSentCommentDraft(
  user: ActorId,
  task: TaskId,
  sent: string,
) {
  if (keptCommentDraft(user, task) === sent) keepCommentDraft(user, task, "");
}

export function forgetCommentDrafts(keepForUserId?: string): void {
  if (!keepForUserId || read()?.userId !== keepForUserId) write(null);
}
