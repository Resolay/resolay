import type { ActorId, CommentId, TaskChangeId, TaskId } from "@resolay/schema";
import { createTabDraftStore } from "./tab-draft.ts";

export type DraftSlot =
  | `sub-task/${TaskId}`
  | TaskId
  | `${TaskId}/${CommentId | `${CommentId}/edit` | `${TaskChangeId}/give` | `${ActorId | "unassigned"}/back` | "to"}`;

type Draft = string | [text: string, detail: string];
const store = createTabDraftStore<Record<string, string>>(
  "resolay-comment-drafts",
);

const draftsOf = (user: ActorId) => store.read(user) ?? {};

export function keptCommentDrafts(
  user: ActorId,
): Readonly<Record<string, string>> {
  return draftsOf(user);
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
  const value = Object.keys(drafts).length === 0 ? undefined : drafts;
  return store.write(user, value);
}

export function restoreCommentDraft(
  user: ActorId,
  slot: DraftSlot,
  text: string,
) {
  return (
    keptCommentDraft(user, slot) !== "" || keepCommentDraft(user, slot, text)
  );
}

export function forgetCommentDrafts(keepForUserId?: string): void {
  store.forget(keepForUserId);
}
