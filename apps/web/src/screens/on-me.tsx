import type { QueryClient } from "@tanstack/react-query";
import { useSuspenseQueries, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { meQuery, onMeQuery, projectsQuery, statusesQuery } from "../api.ts";
import {
  groupOnMe,
  type HoldingRole,
  type OnMeGroup,
  type OnMeRow,
  projectKeysOf,
} from "../on-me.ts";
import { PriorityIcon } from "../ui/priority.tsx";
import { useRowNavigation } from "../ui/use-row-navigation.ts";

export async function loadOnMe(queryClient: QueryClient): Promise<void> {
  const [tasks, projects] = await Promise.all([
    queryClient.ensureQueryData(onMeQuery),
    queryClient.ensureQueryData(projectsQuery),
  ]);
  await Promise.all(
    projectKeysOf(tasks, projects).map((key) =>
      queryClient.ensureQueryData(statusesQuery(key)),
    ),
  );
}

export function OnMeScreen() {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: tasks } = useSuspenseQuery(onMeQuery);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const statuses = useSuspenseQueries({
    queries: projectKeysOf(tasks, projects).map(statusesQuery),
    combine: (results) => results.flatMap((result) => result.data),
  });
  const groups = groupOnMe(tasks, statuses, me.id);
  const listRef = useRowNavigation<HTMLDivElement>();

  return (
    <div className="mx-auto max-w-5xl px-4 py-6">
      <div className="flex items-baseline gap-2 px-2">
        <h1 className="text-base font-semibold">On me</h1>
        <span className="text-ink-muted">{tasks.length}</span>
      </div>
      {groups.length === 0 ? (
        <div className="mt-24 text-center">
          <p className="font-medium">Nothing on you</p>
          <p className="mt-1 text-ink-muted">
            Tasks you hold as the assignee or the delegate show up here.
          </p>
        </div>
      ) : (
        <div ref={listRef} className="mt-4 grid gap-6">
          {groups.map((group) => (
            <TaskGroup key={group.label} group={group} />
          ))}
        </div>
      )}
    </div>
  );
}

function TaskGroup({ group }: { group: OnMeGroup }) {
  return (
    <section aria-label={group.label}>
      <h2 className="flex items-baseline gap-2 px-2 pb-1 text-[13px] font-medium text-ink-muted">
        {group.label}
        <span className="text-ink-faint">{group.rows.length}</span>
      </h2>
      <ul className="overflow-hidden rounded-lg border border-line bg-surface">
        {group.rows.map((row) => (
          <TaskRow key={row.task.id} row={row} />
        ))}
      </ul>
    </section>
  );
}

const roleLabels: Record<HoldingRole, string> = {
  assignee: "Assignee",
  delegate: "Delegate",
};

function TaskRow({ row: { task, status, role } }: { row: OnMeRow }) {
  return (
    <li className="border-line border-b last:border-b-0">
      <Link
        to="/tasks/$identifier"
        params={{ identifier: task.identifier }}
        data-row
        className="flex h-10 items-center gap-3 px-3 text-[13px] outline-offset-[-2px] hover:bg-hover focus-visible:bg-hover"
      >
        <PriorityIcon priority={task.priority} />
        <span className="w-20 shrink-0 font-mono text-xs text-ink-muted">
          {task.identifier}
        </span>
        <span
          aria-hidden
          className="size-2.5 shrink-0 rounded-full"
          style={{ backgroundColor: status?.color ?? "var(--line)" }}
        />
        <span className="min-w-0 flex-1 truncate">{task.title}</span>
        {status === null ? null : (
          <span className="shrink-0 text-xs text-ink-muted">{status.name}</span>
        )}
        <span className="w-18 shrink-0 rounded-full border border-line px-2 py-0.5 text-center text-xs text-ink-muted">
          {roleLabels[role]}
        </span>
      </Link>
    </li>
  );
}
