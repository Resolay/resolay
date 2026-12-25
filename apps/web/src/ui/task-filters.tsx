import type { ActorId, ProjectKey, Status } from "@resolay/schema";
import { useSuspenseQuery } from "@tanstack/react-query";
import { DropdownMenu } from "radix-ui";
import { useEffect, useState } from "react";
import { labelsQuery, membersQuery, meQuery } from "../api.ts";
import { useActorNames } from "../names.ts";
import { singleKeyShortcutsOn } from "../shell-keys.ts";
import {
  type FilterKey,
  filtersFromSearch,
  hasFilters,
  isFilterKey,
  type TaskFilters,
  toggleFilter,
} from "../task-filters.ts";
import { Button, buttonStyles } from "./button.tsx";
import { Chevron } from "./chevron.tsx";
import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuTrigger,
  menuItem,
  menuSurface,
} from "./menu.tsx";
import { priorities, priorityOf } from "./priority.tsx";

const dueText: Record<string, string> = {
  overdue: "Overdue",
  soon: "Next 7 days",
  none: "No due date",
};
const fields: readonly [FilterKey, string][] = [
  ["status", "Status"],
  ["assignee", "Assignee"],
  ["priority", "Priority"],
  ["label", "Labels"],
  ["due", "Due date"],
];
type Props = {
  projectKey: ProjectKey;
  filters: TaskFilters;
  statuses: readonly Status[];
  onChange: (next: TaskFilters) => void;
};

export function TaskFilterMenu(p: Props) {
  const { projectKey, filters, statuses, onChange } = p;
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: members } = useSuspenseQuery(membersQuery(projectKey));
  const { data: labels } = useSuspenseQuery(labelsQuery(projectKey));
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isFilterKey(e, singleKeyShortcutsOn)) return;
      e.preventDefault();
      setOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const choices: Record<FilterKey, [string, string][]> = {
    status: [...statuses]
      .sort((a, b) => a.position - b.position)
      .map((s) => [s.id, s.name]),
    assignee: [
      ["none", "No assignee"],
      [me.id, me.displayName],
      ...members
        .filter((m) => m.actor.id !== me.id)
        .map((m): [string, string] => [m.actor.id, m.actor.displayName]),
    ],
    priority: priorities.map((x) => [String(x.value), x.label]),
    label: [
      ["none", "No label"],
      ...labels.map((l): [string, string] => [l.id, l.name]),
    ],
    due: Object.entries(dueText),
  };
  return (
    <Menu modal={false} open={open} onOpenChange={setOpen}>
      <MenuTrigger
        aria-label="Filter"
        title="Filter"
        className={buttonStyles("secondary")}
      >
        <svg viewBox="0 0 16 16" aria-hidden className="size-3.5">
          <path
            d="M2.5 3.5h11l-4 5v4l-3-1.5V8.5z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
        </svg>
        <span className="max-lg:hidden">Filter</span>
      </MenuTrigger>
      <MenuContent align="end" className="w-48">
        {fields.map(([k, label]) => (
          <DropdownMenu.Sub key={k}>
            <DropdownMenu.SubTrigger className={menuItem}>
              {label}
              <Chevron className="ml-auto -rotate-90" />
            </DropdownMenu.SubTrigger>
            <DropdownMenu.Portal>
              <DropdownMenu.SubContent
                collisionPadding={8}
                className={`${menuSurface} max-w-[calc(100vw-1rem)]`}
              >
                {choices[k].map(([v, text]) => (
                  <MenuCheckboxItem
                    key={v}
                    checked={filters[k].includes(v)}
                    onCheckedChange={() =>
                      onChange(toggleFilter(filters, k, v))
                    }
                  >
                    <span className="truncate">{text}</span>
                  </MenuCheckboxItem>
                ))}
              </DropdownMenu.SubContent>
            </DropdownMenu.Portal>
          </DropdownMenu.Sub>
        ))}
      </MenuContent>
    </Menu>
  );
}

export function TaskFilterChips(p: Props) {
  const { projectKey, filters, statuses, onChange } = p;
  const { data: labels } = useSuspenseQuery(labelsQuery(projectKey));
  const actorName = useActorNames();
  if (!hasFilters(filters)) return null;
  const nameOf: Record<FilterKey, (v: string) => string> = {
    status: (v) => statuses.find((s) => s.id === v)?.name ?? "Unknown status",
    assignee: (v) => (v === "none" ? "No assignee" : actorName(v as ActorId)),
    priority: (v) => priorityOf(Number(v)).label,
    label: (v) =>
      v === "none"
        ? "No label"
        : (labels.find((l) => l.id === v)?.name ?? "Unknown label"),
    due: (v) => dueText[v] ?? v,
  };
  return (
    <section
      aria-label="Active filters"
      className="mx-auto mt-3 flex max-w-248 flex-wrap items-center gap-1.5 px-2"
    >
      {fields
        .filter(([k]) => filters[k].length > 0)
        .map(([k, label]) => (
          <span
            key={k}
            className="inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-surface py-0.5 pr-1 pl-2 text-xs text-ink"
          >
            <span className="truncate">
              <span className="text-ink-muted">{label}:</span>{" "}
              {filters[k].map(nameOf[k]).join(", ")}
            </span>
            <button
              type="button"
              aria-label={`Remove ${label} filter`}
              onClick={() => onChange({ ...filters, [k]: [] })}
              className="grid size-5 shrink-0 place-items-center rounded text-ink-muted hover:bg-hover hover:text-ink"
            >
              ×
            </button>
          </span>
        ))}
      <Button
        variant="ghost"
        className="h-7 px-2 text-xs"
        onClick={() => onChange(filtersFromSearch({}))}
      >
        Clear filters
      </Button>
    </section>
  );
}
