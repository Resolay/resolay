import type { AuditEntry, AuditEntryType } from "@resolay/schema";
import {
  type QueryClient,
  useSuspenseInfiniteQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { DropdownMenu } from "radix-ui";
import { Fragment, useId } from "react";
import {
  actorsQuery,
  auditEntriesQuery,
  auditEntryTypesQuery,
  identityProvidersQuery,
  meQuery,
  usersQuery,
} from "../api.ts";
import {
  type AuditEntriesQuery,
  type AuditLogSearch,
  type AuditOutcome,
  auditEntriesQueryOf,
  auditLogSearchOf,
  auditTypesOf,
  metadataFieldsOf,
  outcomeLabels,
  outcomeOf,
} from "../audit-log.ts";
import { Button } from "../ui/button.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { SelectField } from "../ui/fields.tsx";
import { FormAlert } from "../ui/form-alert.tsx";
import {
  keepMenuOpen,
  Menu,
  MenuContent,
  MenuItemCheck,
  MenuTrigger,
} from "../ui/menu.tsx";
import { rows } from "../ui/section.tsx";
import { SwitchTrack } from "../ui/switch-track.tsx";
import { TextField } from "../ui/text-field.tsx";
import { When } from "../ui/when.tsx";
import { NotFound } from "./not-found.tsx";

export async function loadAuditLog(
  queryClient: QueryClient,
  query: AuditEntriesQuery,
): Promise<void> {
  const me = await queryClient.ensureQueryData(meQuery);
  if (me.role !== "admin") return;
  await Promise.all([
    queryClient.ensureInfiniteQueryData(auditEntriesQuery(query)),
    queryClient.ensureQueryData(auditEntryTypesQuery),
    queryClient.ensureQueryData(usersQuery),
    queryClient.ensureQueryData(actorsQuery),
    queryClient.ensureQueryData(identityProvidersQuery),
  ]);
}

export function AuditLogScreen({ search }: { search: AuditLogSearch }) {
  const { data: me } = useSuspenseQuery(meQuery);
  return me.role === "admin" ? <AuditLog search={search} /> : <NotFound />;
}

type FilterChange = { [Filter in keyof AuditLogSearch]?: unknown };

type ChangeFilter = (
  changeOf: (latest: AuditLogSearch) => FilterChange,
) => void;

const lastCalendarDay = "9999-12-31";

function AuditLog({ search }: { search: AuditLogSearch }) {
  const navigate = useNavigate({ from: "/settings/audit-log" });
  const change: ChangeFilter = (changeOf) => {
    void navigate({
      search: (latest) => auditLogSearchOf({ ...latest, ...changeOf(latest) }),
      replace: true,
    });
  };
  return (
    <div className="mx-auto grid max-w-5xl grid-cols-1 gap-6 px-6 py-8">
      <header className="grid gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Audit log</h1>
        <p className="text-[13px] text-ink-muted">
          Sign-ins and security changes in this workspace, newest first. Entries
          are kept for 90 days.
        </p>
      </header>
      <fieldset aria-label="Filters" className="flex flex-wrap items-end gap-3">
        <TypeFilter search={search} change={change} />
        <PersonFilter search={search} change={change} />
        <TextField
          label="From"
          type="date"
          max={lastCalendarDay}
          value={search.from ?? ""}
          onChange={(event) => {
            const from = event.currentTarget.value;
            change(() => ({ from }));
          }}
        />
        <TextField
          label="To"
          type="date"
          max={lastCalendarDay}
          value={search.to ?? ""}
          onChange={(event) => {
            const to = event.currentTarget.value;
            change(() => ({ to }));
          }}
        />
        <button
          type="button"
          role="switch"
          aria-checked={search.hideSignIns === true}
          onClick={() =>
            change((latest) => ({ hideSignIns: latest.hideSignIns !== true }))
          }
          className="inline-flex h-9 items-center gap-2 rounded-md px-2 text-[13px] font-medium hover:bg-hover"
        >
          Hide sign-ins
          <SwitchTrack on={search.hideSignIns === true} />
        </button>
      </fieldset>
      <Entries search={search} />
    </div>
  );
}

function TypeFilter({
  search,
  change,
}: {
  search: AuditLogSearch;
  change: ChangeFilter;
}) {
  const { data: types } = useSuspenseQuery(auditEntryTypesQuery);
  const chosen = auditTypesOf(search.type);
  const id = useId();

  function choose(type: AuditEntryType, checked: boolean) {
    change((latest) => {
      const others = auditTypesOf(latest.type).filter((each) => each !== type);
      return { type: (checked ? [...others, type] : others).join(",") };
    });
  }

  return (
    <div className="grid min-w-0 gap-1.5">
      <span id={`${id}-label`} className="text-[13px] font-medium">
        Type
      </span>
      <Menu modal={false}>
        <MenuTrigger
          id={`${id}-trigger`}
          aria-labelledby={`${id}-label ${id}-trigger`}
          className="flex h-9 min-w-0 max-w-64 items-center justify-between gap-2 rounded-md border border-line bg-surface px-2.5 text-sm text-ink hover:bg-hover"
        >
          <span className="truncate">
            {chosen.length === 0 ? "All types" : chosen.join(", ")}
          </span>
          <svg viewBox="0 0 16 16" aria-hidden className="size-3.5 shrink-0">
            <path
              d="m4 6 4 4 4-4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </MenuTrigger>
        <MenuContent
          align="start"
          className="max-h-(--radix-dropdown-menu-content-available-height) w-80 max-w-[calc(100vw-1rem)] overflow-y-auto"
        >
          {types.map(({ type, description }) => (
            <DropdownMenu.CheckboxItem
              key={type}
              checked={chosen.includes(type)}
              onCheckedChange={(checked) => choose(type, checked)}
              onSelect={keepMenuOpen}
              aria-labelledby={`${id}-${type}`}
              aria-describedby={`${id}-${type}-description`}
              className="flex cursor-default select-none items-start gap-2 rounded-md px-2 py-1.5 text-ink outline-none data-highlighted:bg-hover"
            >
              <MenuItemCheck />
              <span className="grid min-w-0 gap-0.5">
                <span id={`${id}-${type}`} className="font-mono text-xs">
                  {type}
                </span>
                <span
                  id={`${id}-${type}-description`}
                  className="text-xs text-ink-muted"
                >
                  {description}
                </span>
              </span>
            </DropdownMenu.CheckboxItem>
          ))}
        </MenuContent>
      </Menu>
    </div>
  );
}

function PersonFilter({
  search,
  change,
}: {
  search: AuditLogSearch;
  change: ChangeFilter;
}) {
  const { data: users } = useSuspenseQuery(usersQuery);
  const people = users.toSorted((one, other) =>
    one.displayName.localeCompare(other.displayName),
  );
  return (
    <div className="w-56 max-w-full">
      <SelectField
        label="Person"
        value={search.actor ?? ""}
        onChange={(event) => {
          const actor = event.currentTarget.value;
          change(() => ({ actor }));
        }}
      >
        <option value="">All people</option>
        {people.map((person) => (
          <option key={person.id} value={person.id}>
            {person.displayName} (@{person.handle})
          </option>
        ))}
      </SelectField>
    </div>
  );
}

function useNames(): ReadonlyMap<string, string> {
  const { data: users } = useSuspenseQuery(usersQuery);
  const { data: actors } = useSuspenseQuery(actorsQuery);
  const { data: providers } = useSuspenseQuery(identityProvidersQuery);
  return new Map(
    [...users, ...actors, ...providers].map(({ id, displayName }) => [
      id,
      displayName,
    ]),
  );
}

const cell = "px-2 py-2 align-top font-normal @xl:px-3";
const wideOnly = "hidden @xl:table-cell";

function Entries({ search }: { search: AuditLogSearch }) {
  const entries = useSuspenseInfiniteQuery(
    auditEntriesQuery(auditEntriesQueryOf(search)),
  );
  const { data: types } = useSuspenseQuery(auditEntryTypesQuery);
  const descriptions = new Map(
    types.map(({ type, description }) => [type, description]),
  );
  const names = useNames();
  const shown = entries.data.pages.flatMap((page) => page.data);
  if (shown.length === 0) {
    return Object.keys(search).length === 0 ? (
      <EmptyState title="No audit entries">
        Sign-ins and changes by admins appear here.
      </EmptyState>
    ) : (
      <EmptyState title="No audit entries match the filters">
        Change or remove a filter to see more entries.
      </EmptyState>
    );
  }
  return (
    <div className="@container grid gap-3">
      <div className={`${rows} overflow-x-auto`}>
        <table aria-label="Audit log" className="w-full text-left text-[13px]">
          <thead className="text-xs text-ink-muted">
            <tr className="border-line border-b">
              <th className={cell}>Time</th>
              <th className={cell}>Type</th>
              <th className={cell}>Actor</th>
              <th className={`${cell} ${wideOnly}`}>IP</th>
              <th className={cell}>Metadata</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((entry) => (
              <EntryRow
                key={entry.id}
                entry={entry}
                description={descriptions.get(entry.type)}
                names={names}
              />
            ))}
          </tbody>
        </table>
      </div>
      {entries.isFetchNextPageError ? (
        <FormAlert>
          <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {entries.error?.message}
            <Button onClick={() => entries.fetchNextPage()}>Try again</Button>
          </span>
        </FormAlert>
      ) : entries.hasNextPage ? (
        <div>
          <Button
            disabled={entries.isFetchingNextPage}
            onClick={() => entries.fetchNextPage()}
          >
            Load more
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function Missing({ label }: { label: string }) {
  return (
    <span className="text-ink-faint">
      <span aria-hidden>—</span>
      <span className="sr-only">{label}</span>
    </span>
  );
}

const outcomeTones: Record<AuditOutcome, string> = {
  success: "border-line text-ink-muted",
  failure: "border-danger/30 text-danger",
  denied: "border-danger/30 text-danger",
};

function EntryRow({
  entry,
  description,
  names,
}: {
  entry: AuditEntry;
  description: string | undefined;
  names: ReadonlyMap<string, string>;
}) {
  const outcome = outcomeOf(entry.metadata);
  return (
    <tr className="border-line border-b last:border-b-0">
      <td className={`${cell} @xl:whitespace-nowrap`}>
        <When at={entry.createdAt} />
      </td>
      <td className={`${cell} font-mono text-xs @xl:[&_wbr]:hidden`}>
        <span title={description}>
          <TypeName type={entry.type} />
        </span>
      </td>
      <td className={cell}>
        {entry.actor === null ? (
          <Missing label="No actor" />
        ) : (
          <>
            <div className="font-medium">{entry.actor.displayName}</div>
            <div className="text-xs text-ink-muted">@{entry.actor.handle}</div>
          </>
        )}
      </td>
      <td className={`${cell} ${wideOnly} whitespace-nowrap font-mono text-xs`}>
        {entry.ip ?? <Missing label="No IP address" />}
      </td>
      <td className={cell}>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          {outcome === null ? null : (
            <span
              className={`whitespace-nowrap rounded border px-1.5 text-[11px] ${outcomeTones[outcome]}`}
            >
              {outcomeLabels[outcome]}
            </span>
          )}
          {metadataFieldsOf(entry.metadata, names).map(({ key, value }) => (
            <span key={key} className="wrap-anywhere">
              <span className="text-ink-muted">{key}:</span> {value}
            </span>
          ))}
          {entry.ip === null ? null : (
            <span className="wrap-anywhere @xl:hidden">
              <span className="text-ink-muted">IP:</span>{" "}
              <span className="font-mono text-xs">{entry.ip}</span>
            </span>
          )}
        </div>
      </td>
    </tr>
  );
}

function TypeName({ type }: { type: AuditEntryType }) {
  const [first, ...rest] = type.split(/(?=[A-Z])/);
  return (
    <>
      {first}
      {rest.map((word) => (
        <Fragment key={word}>
          <wbr />
          {word}
        </Fragment>
      ))}
    </>
  );
}
