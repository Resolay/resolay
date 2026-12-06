import type { HiddenTask } from "@resolay/schema";

export function isHiddenTask<Readable extends { id: string }>(
  task: Readable | HiddenTask,
): task is HiddenTask {
  return "hidden" in task && task.hidden === true;
}
