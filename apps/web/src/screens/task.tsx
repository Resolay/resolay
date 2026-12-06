import { useSuspenseQuery } from "@tanstack/react-query";
import { taskQuery } from "../api.ts";

export function TaskScreen({ identifier }: { identifier: string }) {
  const { data: task } = useSuspenseQuery(taskQuery(identifier));
  return (
    <div className="mx-auto max-w-3xl px-6 py-8">
      <p className="font-mono text-xs text-ink-muted">{task.identifier}</p>
      <h1 className="mt-1 text-xl font-semibold tracking-tight">
        {task.title}
      </h1>
    </div>
  );
}
