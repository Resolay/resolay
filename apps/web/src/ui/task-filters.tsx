import type {
  ActorId,
  ListedTask,
  ProjectKey,
  Status,
  ViewCondition,
} from "@resolay/schema";
import {
  useQueries,
  useSuspenseQueries,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { DropdownMenu } from "radix-ui";
import {
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  everyActorQuery,
  labelsQuery,
  membersQuery,
  meQuery,
  outcomesQuery,
} from "../api.ts";
import { commentSearchHint, taskSearchScope } from "../commands.ts";
import { shownName } from "../names.ts";
import { singleKeyShortcutsOn } from "../shell-keys.ts";
import {
  clearFilter,
  type FilterKey,
  filtersFromSearch,
  filterValues,
  flipFilter,
  hasCondition,
  hasFilters,
  isFilterKey,
  type TaskFilters,
  textOf,
  toggleFilter,
} from "../task-filters.ts";
import { duplicateNames, type EligibleActor } from "../team-actors.ts";
import { ClippedName } from "./actor-name.tsx";
import { Button, buttonStyles } from "./button.tsx";
import { Chevron } from "./chevron.tsx";
import { Dialog, DialogContent } from "./dialog.tsx";
import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuTrigger,
  menuItem,
  menuSurface,
} from "./menu.tsx";
import { priorities, priorityOf } from "./priority.tsx";
import { TextField } from "./text-field.tsx";

const dueText: Record<string, string> = {
  overdue: "Overdue",
  soon: "Next 7 days",
  none: "No due date",
};
const updatedText: Record<string, string> = {
  last7: "In the last 7 days",
  older30: "More than 30 days ago",
  older60: "More than 60 days ago",
  older90: "More than 90 days ago",
};
const pullRequestText: Record<string, string> = {
  open: "Open",
  draft: "Draft",
  merged: "Merged",
  closed: "Closed",
  none: "No pull request",
};
const fields: readonly [FilterKey, string][] = [
  ["status", "Status"],
  ["assignee", "Assignee"],
  ["holder", "Holder"],
  ["priority", "Priority"],
  ["label", "Labels"],
  ["project", "Project"],
  ["due", "Due date"],
  ["updated", "Updated"],
  ["pullRequest", "Pull request"],
];
const chipFields: readonly [FilterKey, string][] = [
  ["team", "Team"],
  ["statusType", "Status type"],
  ...fields,
];
type Choices = Partial<
  Record<FilterKey, readonly (readonly [string, string])[]>
>;
type PendingNames = Partial<Record<FilterKey, boolean>>;
type Props = {
  projectKey?: ProjectKey;
  availableFields?: readonly FilterKey[];
  members?: readonly EligibleActor[];
  choices?: Choices;
  onFieldOpen?: (key: FilterKey) => void;
  allowText?: boolean;
  filters: TaskFilters;
  statuses?: readonly Status[];
  onChange: (next: TaskFilters) => void;
  saved?: boolean;
  start?: ReactNode;
  children?: ReactNode;
};

function focusFilterEntry(entry: HTMLElement | null) {
  entry?.focus({ preventScroll: true });
}

export function focusFilterButton() {
  const button = document.querySelector<HTMLElement>(
    'button[aria-label="Filter"]',
  );
  button?.focus();
  button?.scrollIntoView({ block: "nearest" });
}

const actorLabel = (a: EligibleActor | undefined, dupes: Set<string>) =>
  !a
    ? "A former member"
    : dupes.has(a.displayName)
      ? `${shownName(a)} @${a.handle}`
      : shownName(a);

const useLabels = (k?: ProjectKey) =>
  useQueries({
    queries: k ? Array.of({ ...labelsQuery(k), refetchOnReconnect: true }) : [],
  })[0]?.data;

const useActors = (needed: boolean) =>
  useQueries({ queries: needed ? Array.of(everyActorQuery) : [] })[0]?.data;

export function useFilterProjects(key?: ProjectKey) {
  const { data: me } = useSuspenseQuery(meQuery);
  const options = [false, true].map((archived) =>
    outcomesQuery(me.id, key, undefined, archived),
  );
  const [active, archived] = useQueries({ queries: key ? options : [] });
  return active?.data && archived?.data && [...active.data, ...archived.data];
}

export function TaskFilterMenu(p: Props & { tasks?: readonly ListedTask[] }) {
  const {
    projectKey,
    availableFields,
    filters,
    statuses = [],
    onChange,
    tasks = [],
  } = p;
  const shownFields = projectKey
    ? fields
    : availableFields
      ? chipFields.filter(([k]) => availableFields.includes(k))
      : [];
  const needActors = Boolean(
    projectKey ||
      availableFields?.some((k) => k === "assignee" || k === "holder"),
  );
  const full = (k: FilterKey) =>
    p.saved === true && filterValues(filters, k).length >= 100;
  const { data: me } = useSuspenseQuery(meQuery);
  const members =
    useSuspenseQueries({
      queries: projectKey ? Array.of(membersQuery(projectKey)) : [],
    })[0]?.data ?? [];
  const actors = useActors(needActors);
  const labels = useLabels(projectKey);
  const [open, setOpen] = useState(false);
  const projects = useFilterProjects(open ? projectKey : undefined);
  const [editing, edit] = useState(false);
  const place = useRef<{ from: HTMLElement; y: number; at: string }>(null);
  const pointer = useRef<{ x: number; y: number }>(null);
  const trackPointer = (event: PointerEvent) => {
    pointer.current = { x: event.clientX, y: event.clientY };
  };
  const ignoreStillLeave = (event: PointerEvent) => {
    if (
      pointer.current?.x === event.clientX &&
      pointer.current?.y === event.clientY
    )
      event.preventDefault();
  };
  const narrow =
    open &&
    window.matchMedia("(max-width: 767px) and (pointer: coarse)").matches;
  const trigger = useRef<HTMLButtonElement>(null);
  const anchor = narrow && trigger.current?.getBoundingClientRect();
  const [step, setStep] = useState<{ key: FilterKey; values: boolean }>();
  const field =
    narrow && step?.values && shownFields.find(([k]) => k === step.key);
  const showMenu = (next: boolean) => {
    if (!next) setStep(undefined);
    setOpen(next);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isFilterKey(e, singleKeyShortcutsOn)) return;
      e.preventDefault();
      const from = document.activeElement as HTMLElement;
      place.current = { from, y: scrollY, at: location.href };
      focusFilterButton();
      setOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const byId = new Map<ActorId, EligibleActor>([
    [me.id, me],
    ...(actors ?? []).map((a) => [a.id, a] as const),
  ]);
  const ids = [
    ...new Set<ActorId>([
      me.id,
      ...members.flatMap((m) => (m.actor.deactivatedAt ? [] : [m.actor.id])),
      ...(p.members ?? []).flatMap((m) => (m.deactivatedAt ? [] : [m.id])),
      ...tasks.flatMap((t) => t.assigneeId ?? []),
      ...tasks.flatMap((t) => t.holderId ?? []),
      ...([...filters.assignee, ...filters.holder].filter(
        (id) => id !== "me" && id !== "none",
      ) as ActorId[]),
    ]),
  ];
  const dupes = duplicateNames(ids.flatMap((id) => byId.get(id) ?? []));
  const people = ids.map((id): [string, string] => [
    id,
    actors ? actorLabel(byId.get(id), dupes) : "…",
  ]);
  const choices: Choices = {
    ...p.choices,
    status: [...statuses]
      .sort((a, b) => a.position - b.position)
      .map((s) => [s.id, s.name]),
    assignee: [["me", "Me"], ["none", "Unassigned"], ...people],
    holder: [["me", "Me"], ["none", "Unassigned"], ...people],
    priority: priorities.map((x) => [String(x.value), x.label]),
    label: [
      ["none", "No label"],
      ...(p.choices?.label ??
        labels?.map(({ id, name }) => [id, name] as const) ??
        []),
    ],
    project: [
      ["none", "No project"],
      ...(p.choices?.project ??
        projects?.map(({ id, name }) => [id, name] as const) ??
        []),
    ],
    due: Object.entries(dueText),
    updated: Object.entries(updatedText),
    pullRequest: Object.entries(pullRequestText),
  };
  const valuesOf = (k: FilterKey) => {
    const wrap = narrow || k === "updated";
    return (
      <>
        {k === "holder" && <MenuLabel>Who has the task now</MenuLabel>}
        {full(k) && (
          <p
            id={`limit-${k}`}
            className={`sticky ${narrow ? "top-8" : "top-0"} bg-surface p-2`}
          >
            A condition holds at most 100 values.
          </p>
        )}
        {choices[k]?.map(([v, text]) => (
          <MenuCheckboxItem
            key={v}
            checked={filterValues(filters, k).includes(v)}
            disabled={full(k) && !filterValues(filters, k).includes(v)}
            className={`data-disabled:opacity-50 ${wrap ? "max-md:h-auto max-md:min-h-8 max-md:py-1" : ""}`}
            onPointerLeave={ignoreStillLeave}
            onCheckedChange={() => onChange(toggleFilter(filters, k, v))}
          >
            {wrap ? (
              <bdi className="min-w-0 wrap-anywhere">{text}</bdi>
            ) : (
              <ClippedName label={text} />
            )}
          </MenuCheckboxItem>
        ))}
      </>
    );
  };
  return (
    <Menu modal={false} open={open} onOpenChange={showMenu}>
      <Dialog open={editing} onOpenChange={edit}>
        <DialogContent
          title="Text"
          description={
            p.choices
              ? "List links include this text."
              : "List links include this text. Readers of a shared view can see its text filter."
          }
          onCloseAutoFocus={focusFilterButton}
        >
          <form
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              const q = textOf(new FormData(event.currentTarget).get("text"));
              onChange({ ...filters, q });
              edit(false);
            }}
          >
            <TextField
              label="Text"
              hint={taskSearchScope}
              name="text"
              defaultValue={filters.q}
              onInput={({ currentTarget: input }) => {
                const long = input.value.trim().length > 200;
                input.setCustomValidity(
                  long ? "Use up to 200 characters." : "",
                );
              }}
            />
            <Button type="submit">Apply</Button>
          </form>
        </DialogContent>
      </Dialog>
      <MenuTrigger
        ref={trigger}
        aria-label="Filter"
        title="Filter"
        className={`${buttonStyles("secondary")} max-lg:w-7 max-lg:px-0`}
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
      <MenuContent
        align="end"
        side={
          anchor && anchor.top > innerHeight - anchor.bottom ? "top" : "bottom"
        }
        className={`w-48 ${narrow ? "max-h-[min(22rem,var(--radix-dropdown-menu-content-available-height))]!" : ""} ${field ? "scroll-pt-9" : ""}`}
        {...(field && {
          "aria-label": field[1],
          "aria-labelledby": undefined,
          "aria-describedby": full(field[0]) ? `limit-${field[0]}` : undefined,
        })}
        onPointerOverCapture={trackPointer}
        onPointerMoveCapture={trackPointer}
        onInteractOutside={() => {
          place.current = null;
        }}
        onEscapeKeyDown={(event) => {
          const back = place.current;
          if (back?.at !== location.href || back.from.isConnected) return;
          event.preventDefault();
          showMenu(false);
          focusFilterButton();
        }}
        onCloseAutoFocus={(event) => {
          const back = place.current;
          place.current = null;
          if (event.defaultPrevented) return;
          if (back?.at !== location.href || !back.from.isConnected) return;
          event.preventDefault();
          if (back.from === document.body) focusFilterButton();
          back.from.focus({ preventScroll: true });
          scrollTo(0, back.y);
        }}
      >
        {field ? (
          <>
            <MenuItem
              ref={focusFilterEntry}
              className="sticky top-0 z-10 bg-surface"
              onSelect={(event) => {
                event.preventDefault();
                setStep({ key: field[0], values: false });
              }}
            >
              <Chevron className="rotate-90" />
              {field[1]}
            </MenuItem>
            {valuesOf(field[0])}
          </>
        ) : (
          shownFields.map(([k, label]) =>
            narrow ? (
              <MenuItem
                key={k}
                ref={step?.key === k ? focusFilterEntry : undefined}
                onSelect={(event) => {
                  event.preventDefault();
                  setStep({ key: k, values: true });
                  p.onFieldOpen?.(k);
                }}
              >
                {filters.not.includes(k) ? `${label} is not` : label}
                <Chevron className="ml-auto -rotate-90" />
              </MenuItem>
            ) : (
              <DropdownMenu.Sub
                key={k}
                onOpenChange={(open) => open && p.onFieldOpen?.(k)}
              >
                <DropdownMenu.SubTrigger
                  className={menuItem}
                  onPointerLeave={ignoreStillLeave}
                >
                  {filters.not.includes(k) ? `${label} is not` : label}
                  <Chevron className="ml-auto -rotate-90" />
                </DropdownMenu.SubTrigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.SubContent
                    aria-describedby={full(k) ? `limit-${k}` : undefined}
                    collisionPadding={8}
                    className={`${menuSurface} max-md:min-w-0 max-w-(--radix-dropdown-menu-content-available-width)!`}
                    onPointerOverCapture={trackPointer}
                    onPointerMoveCapture={trackPointer}
                  >
                    {valuesOf(k)}
                  </DropdownMenu.SubContent>
                </DropdownMenu.Portal>
              </DropdownMenu.Sub>
            ),
          )
        )}
        {!field && p.allowText !== false && (
          <MenuItem
            onPointerLeave={ignoreStillLeave}
            onSelect={() => edit(true)}
          >
            Text
          </MenuItem>
        )}
      </MenuContent>
    </Menu>
  );
}

export function useFilterWords(
  key: ProjectKey | undefined,
  statuses: readonly Status[] = [],
  withProjects?: boolean,
  needActors = false,
  choices?: Choices,
  pendingNames?: PendingNames,
) {
  const labels = useLabels(key);
  const projects = useFilterProjects(withProjects ? key : undefined);
  const actors = useActors(Boolean(key || needActors));
  const dupes = duplicateNames(actors ?? []);
  const named = (
    v: string,
    items: readonly { id: string; name: string }[] | undefined,
    none: string,
  ) =>
    v === "none" ? none : items ? items.find(({ id }) => id === v)?.name : "…";
  const nameOf: Record<FilterKey, (v: string) => string | undefined> = {
    team: () => undefined,
    statusType: () => undefined,
    status: (v) => statuses.find((s) => s.id === v)?.name,
    assignee: (v) => {
      if (v === "me") return "Me";
      if (v === "none") return "Unassigned";
      if (!actors) return "…";
      const actor = actors.find((x) => x.id === v);
      return actor || !choices ? actorLabel(actor, dupes) : undefined;
    },
    holder: (v) => nameOf.assignee(v),
    priority: (v) => priorityOf(Number(v)).label,
    label: (v) => named(v, labels, "No label"),
    project: (v) => named(v, projects, "No project"),
    due: (v) => dueText[v] ?? v,
    updated: (v) => updatedText[v],
    pullRequest: (v) => pullRequestText[v],
  };
  const valuesOf = (f: TaskFilters, k: FilterKey) =>
    filterValues(f, k)
      .map((v) => {
        const options = choices?.[k];
        const name =
          options && v !== "none"
            ? options.find(([id]) => id === v)?.[1]
            : nameOf[k](v);
        return (
          name ??
          (pendingNames?.[k] ? "…" : choices ? "Unavailable" : `Unknown ${k}`)
        );
      })
      .join(", ");
  const conditionsOf = (f: TaskFilters) =>
    fields
      .filter(([k]) => filterValues(f, k).length > 0)
      .map(
        ([k, label]) =>
          `${label} ${f.not.includes(k) ? "is not" : "is"} ${valuesOf(f, k)}`,
      )
      .concat(f.q ? [`Text is ${f.q}`] : []);
  const goneIn = (f: TaskFilters) =>
    fields.flatMap(([k]) =>
      filterValues(f, k).some((v) => nameOf[k](v) === undefined)
        ? `Unknown ${k}`
        : [],
    );
  return { valuesOf, conditionsOf, goneIn };
}

export function TaskFilterChips(
  p: Props & {
    count: number | undefined;
    pendingNames?: PendingNames;
    fixed?: readonly ViewCondition[];
    removeFixed?: (field: string) => void;
    clear?: () => void;
  },
) {
  const { projectKey, availableFields, filters, statuses, count, onChange } = p;
  const { valuesOf } = useFilterWords(
    projectKey,
    statuses,
    !!filters.project.length,
    Boolean(availableFields?.some((k) => k === "assignee" || k === "holder")),
    p.choices,
    p.pendingNames,
  );
  const active = hasFilters(filters) || !!p.fixed?.length;
  if (!active && !p.start && !p.children) return null;
  const update = (next: TaskFilters) => {
    onChange(next);
    focusFilterButton();
  };
  const isNot = (k: FilterKey) => filters.not.includes(k);
  return (
    <section
      aria-label="Active filters"
      className="mx-auto mt-3 flex max-w-248 flex-wrap items-center gap-1.5 px-2 text-xs"
    >
      {p.start}
      {p.fixed?.map(({ field, operator, values }) => {
        const name =
          field === "text"
            ? "Text"
            : chipFields.find(([key]) => key === field)?.[1];
        return (
          <span
            key={field}
            className="inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-surface py-0.5 pr-1 pl-2"
          >
            <span className="wrap-anywhere">
              {name} {operator === "isNot" ? "is not" : "is"}{" "}
              {values.length
                ? field === "text"
                  ? values[0]
                  : "set in this view"
                : "unavailable to you"}
            </span>
            <button
              type="button"
              aria-label={`Remove ${name} filter`}
              className="grid size-6 shrink-0 place-items-center rounded hover:bg-hover"
              onClick={() => {
                p.removeFixed?.(field);
                focusFilterButton();
              }}
            >
              ×
            </button>
          </span>
        );
      })}
      {filters.q && (
        <span className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border border-line bg-surface py-0.5 pr-1 pl-2 text-ink">
          <span className="shrink-0 text-ink-muted">
            {p.choices ? "Text is " : "Text"}
          </span>
          <span className="min-w-0 wrap-anywhere">{filters.q}</span>
          <button
            type="button"
            aria-label="Remove Text filter"
            onClick={() => update({ ...filters, q: undefined })}
            className="grid size-6 shrink-0 place-items-center rounded text-ink-muted hover:bg-hover hover:text-ink"
          >
            ×
          </button>
        </span>
      )}
      {(p.choices ? chipFields : fields)
        .filter(([k]) => hasCondition(filters, k))
        .map(([k, label]) => (
          <span
            key={k}
            className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border border-line bg-surface py-0.5 pr-1 pl-2 text-xs text-ink"
          >
            <span className="shrink-0 text-ink-muted">{label}</span>{" "}
            <button
              type="button"
              aria-label={`${label} ${isNot(k) ? "is not" : "is"}, switch to ${isNot(k) ? "is" : "is not"}`}
              onClick={() => onChange(flipFilter(filters, k))}
              className="h-6 min-w-6 shrink-0 rounded px-1 font-medium text-ink-muted hover:bg-hover hover:text-ink"
            >
              {isNot(k) ? "is not" : "is"}
            </button>{" "}
            <ClippedName label={valuesOf(filters, k)} />
            <button
              type="button"
              aria-label={`Remove ${label} filter`}
              onClick={() => update(clearFilter(filters, k))}
              className="grid size-6 shrink-0 place-items-center rounded text-ink-muted hover:bg-hover hover:text-ink"
            >
              ×
            </button>
          </span>
        ))}
      <Button
        variant="ghost"
        className="h-7 px-2 text-xs"
        hidden={
          !(projectKey || availableFields?.length || p.fixed?.length) || !active
        }
        onClick={() => {
          if (p.clear) {
            p.clear();
            focusFilterButton();
          } else update(filtersFromSearch({}));
        }}
      >
        Clear filters
      </Button>
      {p.children}
      <span role="status" className="sr-only">
        {count !== undefined && `${count} ${count === 1 ? "task" : "tasks"}`}
      </span>
      {filters.q && count === 0 && <span>{commentSearchHint}</span>}
    </section>
  );
}
