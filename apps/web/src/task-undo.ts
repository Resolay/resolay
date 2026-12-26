import type { ListedTask, Task, UpdateTask } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import type { QueryClient } from "@tanstack/react-query";
import { captureSession, saveChange, showSavedTask } from "./api.ts";
import { problemMessage } from "./problem-message.ts";
import type { Undo } from "./screens/inbox.tsx";
import { inTurn, notChanged, withASlot } from "./task-writes.ts";

const words = {
  statusId: "status",
  priority: "priority",
  assigneeId: "assignee",
  dueOn: "due date",
  labelIds: "labels",
};
const fields = Object.keys(words) as (keyof typeof words)[];
export type Written = { before: ListedTask; saved: Task };
export type UndoChange = UpdateTask | "labelIds";

export function undoOf(
  client: QueryClient,
  change: UndoChange,
  sent: Promise<Written[]>,
) {
  const field =
    typeof change === "string" ? change : fields.find((key) => key in change);
  if (!field) return;
  const value = (task: ListedTask) =>
    field === "labelIds" ? [...task.labelIds].sort().join() : task[field];
  const session = captureSession(client);
  let left: Written[] = [];
  const takeBack = async ({ before, saved }: Written) => {
    if (!session?.isCurrent())
      throw new Error("Your session ended before this change was sent.");
    const { delegateId } = before;
    const cleared = field === "assigneeId" && delegateId !== saved.delegateId;
    const values = (latest: Task): UpdateTask => {
      if (field !== "labelIds")
        return { [field]: before[field], ...(cleared && { delegateId }) };
      const old = new Set(before.labelIds);
      const applied = new Set(saved.labelIds);
      const labelIds = new Set(latest.labelIds)
        .difference(applied.difference(old))
        .union(old.difference(applied));
      return { labelIds: [...labelIds] };
    };
    const { task } = await saveChange(saved, values(saved), values);
    showSavedTask(client, task, session, saved);
  };
  const undo: Undo & { settled: Promise<void> } = {
    done: "",
    task: { identifier: "" },
    paths: [location.pathname],
    waiting: "pending",
    settled: sent.then((written) => {
      left = written.filter(
        ({ before, saved }) => value(before) !== value(saved),
      );
      undo.waiting = left[0] ? undefined : "refused";
      undo.task = left[0]?.saved ?? undo.task;
      undo.done = `Changed ${words[field]} of ${left.length > 1 ? `${left.length} tasks` : undo.task.identifier}`;
    }),
    request: async () => {
      await undo.settled;
      const undone = new Set<string>();
      const reasons = new Set<string>();
      const tasks = left.map(({ saved }) => saved);
      let retry = false;
      const takeBackInTurn = (each: Written) =>
        inTurn(each.saved.id, () => withASlot(() => takeBack(each))).then(
          () => undone.add(each.saved.id),
          (error: Error) => {
            retry ||= !isProblem(error) || error.status >= 500;
            const stale = isProblem(error, "precondition-failed");
            reasons.add(
              stale
                ? "Someone changed it in the meantime."
                : problemMessage(error),
            );
          },
        );
      await Promise.all(left.map(takeBackInTurn));
      left = left.filter(({ saved }) => !undone.has(saved.id));
      await client.invalidateQueries({ queryKey: ["tasks"] });
      const refused = notChanged(tasks, undone, reasons);
      const problem =
        refused && (tasks[1] ? refused : `Not taken back. ${refused}`);
      if (problem && retry) throw new Error(problem);
      undo.problem = problem;
    },
  };
  return undo;
}
