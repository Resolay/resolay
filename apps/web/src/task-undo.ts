import type { ListedTask, Task, UpdateTask } from "@resolay/schema";
import { idempotencyKey, isProblem } from "@resolay/sdk";
import type { QueryClient } from "@tanstack/react-query";
import {
  captureSession,
  saveArchived,
  saveChange,
  showSavedTask,
} from "./api.ts";
import { beginTaskBatch } from "./follow-changes.ts";
import { problemMessage } from "./problem-message.ts";
import type { Undo } from "./screens/inbox.tsx";
import { inTurn, notChanged, withASlot } from "./task-writes.ts";

const words = {
  statusId: "status",
  priority: "priority",
  delegateId: "delegate",
  assigneeId: "assignee",
  dueOn: "due date",
  labelIds: "labels",
  duplicateOf: "duplicate link",
};
const fields = Object.keys(words) as (keyof typeof words)[];
const archive = "archivedAt";
export const taskChangeWords = { ...words, [archive]: "archive" };
export type Written = { before: ListedTask; saved: Task };
export type UndoChange = UpdateTask | "labelIds" | "archivedAt";
type Target = NonNullable<Undo["task"]>;

export function undoOf(
  client: QueryClient,
  change: UndoChange,
  sent: Promise<Written[]>,
  asked = 1,
) {
  const field =
    typeof change === "string" ? change : fields.find((key) => key in change);
  if (!field) return;
  const value = (task: ListedTask) =>
    field === "labelIds" ? [...task.labelIds].sort().join() : task[field];
  const session = captureSession(client);
  const key = idempotencyKey();
  let left: Written[] = [];
  let archived = 0;
  const takeBack = async ({ before, saved }: Written) => {
    if (!session?.isCurrent())
      throw new Error("Your session ended before this change was sent.");
    if (field === archive) {
      const restored = await saveArchived(saved, false, `${key}:${saved.id}`);
      return showSavedTask(client, restored.task, session, saved);
    }
    const { assigneeId, delegateId } = before;
    const both =
      (field === "assigneeId" && delegateId !== saved.delegateId) ||
      (field === "delegateId" && assigneeId !== saved.assigneeId);
    const values = (latest: Task): UpdateTask => {
      if (field === "duplicateOf") return { duplicateOf: null };
      if (field !== "labelIds")
        return {
          [field]: before[field],
          ...(both && { assigneeId, delegateId }),
        };
      const old = new Set(before.labelIds);
      const applied = new Set(saved.labelIds);
      const labelIds = new Set(latest.labelIds)
        .difference(applied.difference(old))
        .union(old.difference(applied));
      return { labelIds: [...labelIds] };
    };
    const retry =
      field === "delegateId" || field === "duplicateOf" ? () => null : values;
    const { task } = await saveChange(saved, values(saved), retry);
    showSavedTask(client, task, session, saved);
  };
  const undo: Undo & { task: Target; settled: Promise<void> } = {
    done: "",
    task: { identifier: "" },
    paths: [location.pathname],
    waiting: "pending",
    onlineOnly: field === "duplicateOf",
    settled: sent.then((written) => {
      left = written.filter(({ before, saved }) =>
        field === "duplicateOf" && typeof change === "object"
          ? before.duplicateOf !== change.duplicateOf
          : value(before) !== value(saved),
      );
      undo.waiting = left[0] ? undefined : "refused";
      undo.task = left[0]?.saved ?? undo.task;
      if (field === archive && !left[1]) undo.archivedTask = left[0]?.saved.id;
      archived = left.length;
      const some = left.length < asked ? `${left.length} of ${asked}` : asked;
      if (field === archive)
        undo.done =
          asked > 1
            ? `Archived ${some} tasks`
            : `Task archived · ${undo.task.identifier}`;
      else if (field === "duplicateOf")
        undo.done = `Marked ${undo.task.identifier} as a duplicate`;
      else
        undo.done = `Changed ${words[field]} of ${left.length > 1 ? `${left.length} tasks` : undo.task.identifier}`;
    }),
    request: async () => {
      await undo.settled;
      const undone = new Set<string>();
      const reasons = new Set<string>();
      const tasks = left.map(({ saved }) => saved);
      const finishBatch =
        tasks.length > 1
          ? beginTaskBatch(client, () => session?.isCurrent() ?? false)
          : undefined;
      let retry = false;
      let gone = 0;
      const takeBackInTurn = (each: Written) =>
        inTurn(each.saved.id, () => withASlot(() => takeBack(each))).then(
          () => undone.add(each.saved.id),
          (error: Error) => {
            retry ||= !isProblem(error) || error.status >= 500;
            const stale = isProblem(error, "precondition-failed");
            if (field === archive && (stale || isProblem(error, "not-found"))) {
              gone += 1;
              return;
            }
            reasons.add(
              stale
                ? "Someone changed it in the meantime."
                : problemMessage(error),
            );
          },
        );
      await Promise.all(left.map(takeBackInTurn));
      left = left.filter(({ saved }) => !undone.has(saved.id));
      if (finishBatch) await finishBatch();
      else await client.invalidateQueries({ queryKey: ["tasks"] });
      const refused = notChanged(tasks, undone, reasons);
      let problem =
        refused && (tasks[1] ? refused : `Not taken back. ${refused}`);
      if (field === archive && refused !== null) {
        undo.done = `Restored ${archived - left.length} of ${archived}`;
        undo.task = tasks.find(({ id }) => undone.has(id)) ?? undo.task;
        if (gone)
          reasons.add(
            `${gone > 1 ? `${gone} changed or are` : "One changed or is"} unavailable.`,
          );
        problem = [...reasons].join(" ");
      }
      if (problem && retry) throw new Error(problem);
      undo.problem = problem;
    },
  };
  return undo;
}
