import {
  type AuditEntry,
  type AuditEntryType,
  ValidationProblem,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  type QueryClient,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { DropdownMenu } from "radix-ui";
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  agentsQuery,
  auditEntriesQuery,
  auditEntryTypesQuery,
  deletedTeamsQuery,
  identityProvidersQuery,
  meQuery,
  projectsQuery,
  usersQuery,
  workspaceQuery,
} from "../api.ts";
import {
  auditAccessDeniedKey,
  handleAuditQueryError,
} from "../audit-access.ts";
import {
  type AuditLogSearch,
  type AuditOutcome,
  auditEntriesQueryOf,
  auditLogSearchOf,
  auditTypesOf,
  dayCount,
  hasAuditLogFilter,
  metadataFieldsOf,
  outcomeLabels,
  outcomeOf,
} from "../audit-log.ts";
import { Button } from "../ui/button.tsx";
import { Chevron } from "../ui/chevron.tsx";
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
  search: AuditLogSearch,
): Promise<void> {
  const me = await queryClient.ensureQueryData(meQuery);
  if (me.workspaceRole !== "owner") return;
  try {
    const denial = queryClient.getQueryData(auditAccessDeniedKey);
    if (denial) {
      await queryClient.fetchInfiniteQuery({
        ...auditEntriesQuery(auditEntriesQueryOf(search), search),
        staleTime: 0,
      });
      await queryClient.fetchQuery({ ...auditEntryTypesQuery, staleTime: 0 });
      if (
        queryClient.getQueryData(auditAccessDeniedKey) === denial &&
        queryClient.getQueryData(meQuery.queryKey)?.id === me.id
      )
        queryClient.setQueryData(auditAccessDeniedKey, null);
    } else {
      await queryClient.ensureInfiniteQueryData(
        auditEntriesQuery(auditEntriesQueryOf(search), search),
      );
      await queryClient.ensureQueryData(auditEntryTypesQuery);
    }
    await Promise.all([
      queryClient.ensureQueryData(usersQuery),
      queryClient.ensureQueryData(agentsQuery),
      queryClient.ensureQueryData(identityProvidersQuery),
      queryClient.ensureQueryData(projectsQuery),
    ]);
  } catch (error) {
    if (isProblem(error) && error.status === 403)
      handleAuditQueryError(queryClient, error, auditEntryTypesQuery.queryKey);
    if (
      queryClient.getQueryData(auditAccessDeniedKey) ||
      (isProblem(error) && error.status === 403)
    )
      return;
    throw error;
  }
}

function useAuditEntries(search: AuditLogSearch, enabled = true) {
  return useInfiniteQuery({
    ...auditEntriesQuery(auditEntriesQueryOf(search), search),
    enabled,
    retryOnMount: false,
  });
}

export function AuditLogScreen({ search }: { search: AuditLogSearch }) {
  const queryClient = useQueryClient();
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: deniedFor } = useQuery({
    queryKey: auditAccessDeniedKey,
    queryFn: (): { userId: string | undefined } | null => null,
    enabled: false,
  });
  useEffect(() => {
    if (
      me.workspaceRole === "owner" ||
      !deniedFor ||
      (deniedFor.userId !== me.id && deniedFor.userId !== undefined)
    )
      return;
    const revalidate = () => {
      void queryClient.refetchQueries({
        queryKey: meQuery.queryKey,
        exact: true,
      });
    };
    window.addEventListener("focus", revalidate);
    return () => window.removeEventListener("focus", revalidate);
  }, [deniedFor, me.id, me.workspaceRole, queryClient]);
  return me.workspaceRole === "owner" ? (
    <AuthorizedAuditLog search={search} />
  ) : (
    <DeniedAuditLog />
  );
}

function DeniedAuditLog() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (document.activeElement === document.body) ref.current?.focus();
  }, []);
  return (
    <div ref={ref} tabIndex={-1}>
      <NotFound />
    </div>
  );
}

function AuthorizedAuditLog({ search }: { search: AuditLogSearch }) {
  const queryClient = useQueryClient();
  const { data: me, dataUpdatedAt } = useSuspenseQuery(meQuery);
  const { data: deniedFor } = useQuery({
    queryKey: auditAccessDeniedKey,
    queryFn: (): { userId: string | undefined } | null => null,
    enabled: false,
  });
  const accessDenied =
    deniedFor != null &&
    (deniedFor.userId === me.id || deniedFor.userId === undefined);
  const entries = useAuditEntries(search, !accessDenied);
  useQuery({ ...auditEntryTypesQuery, enabled: !accessDenied });
  const searchRef = useRef(search);
  searchRef.current = search;
  useEffect(() => {
    if (!accessDenied || !dataUpdatedAt) return;
    let active = true;
    const revalidate = async () => {
      try {
        const current = searchRef.current;
        const denial = queryClient.getQueryData(auditAccessDeniedKey);
        await Promise.all([
          queryClient.fetchInfiniteQuery({
            ...auditEntriesQuery(auditEntriesQueryOf(current), current),
            staleTime: 0,
          }),
          queryClient.fetchQuery({ ...auditEntryTypesQuery, staleTime: 0 }),
          queryClient.fetchQuery({ ...usersQuery, staleTime: 0 }),
          queryClient.fetchQuery({ ...agentsQuery, staleTime: 0 }),
          queryClient.fetchQuery({ ...identityProvidersQuery, staleTime: 0 }),
        ]);
        if (
          active &&
          queryClient.getQueryData(meQuery.queryKey)?.id === me.id &&
          queryClient.getQueryData(auditAccessDeniedKey) === denial
        )
          queryClient.setQueryData(auditAccessDeniedKey, null);
      } catch (error) {
        if (isProblem(error) && error.status === 403)
          handleAuditQueryError(
            queryClient,
            error,
            auditEntryTypesQuery.queryKey,
          );
      }
    };
    void revalidate();
    window.addEventListener("focus", revalidate);
    return () => {
      active = false;
      window.removeEventListener("focus", revalidate);
    };
  }, [accessDenied, dataUpdatedAt, me.id, queryClient]);
  if (accessDenied) return <DeniedAuditLog />;
  return <AuditLog search={search} entries={entries} />;
}

type FilterChange = { [Filter in keyof AuditLogSearch]?: unknown };

type ChangeFilter = (
  changeOf: (latest: AuditLogSearch) => FilterChange,
) => void;

const lastCalendarDay = "9999-12-31";

function AuditLog({
  search,
  entries,
}: {
  search: AuditLogSearch;
  entries: ReturnType<typeof useAuditEntries>;
}) {
  const navigate = useNavigate({ from: "/settings/admin/audit-log" });
  const { data: workspace } = useQuery(workspaceQuery);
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
          Sign-ins and security changes in this workspace, newest first.
          {workspace &&
            ` Entries are kept for ${dayCount(workspace.auditRetentionDays)}.`}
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
      <Entries key={JSON.stringify(search)} search={search} entries={entries} />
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

  function choose(type: AuditEntryType) {
    change((latest) => {
      const selected = auditTypesOf(latest.type);
      return {
        type: (selected.includes(type)
          ? selected.filter((each) => each !== type)
          : [...selected, type]
        ).join(","),
      };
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
          <Chevron />
        </MenuTrigger>
        <MenuContent
          align="start"
          aria-labelledby={`${id}-label`}
          className="w-80 max-w-[calc(100vw-1rem)]"
        >
          {types.map(({ type, description }) => (
            <DropdownMenu.CheckboxItem
              key={type}
              checked={chosen.includes(type)}
              onCheckedChange={() => choose(type)}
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
        {search.actor === undefined ||
        people.some((person) => person.id === search.actor) ? null : (
          <option value={search.actor}>Unknown person</option>
        )}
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
  const { data: agents } = useSuspenseQuery(agentsQuery);
  const { data: providers } = useSuspenseQuery(identityProvidersQuery);
  const { data: teams } = useSuspenseQuery(projectsQuery);
  return new Map<string, string>([
    ...[...users, ...agents].map(
      ({ id, displayName, handle }) =>
        [id, `${displayName} (@${handle})`] as const,
    ),
    ...providers.map(
      ({ id, displayName, slug }) => [id, `${displayName} (${slug})`] as const,
    ),
    ...teams.map(
      ({ id, key, name }) => [id, `${key} · ${name} (${id})`] as const,
    ),
  ]);
}

const cell = "px-2 py-2 align-top font-normal @xl:px-3";
const wideOnly = "hidden @xl:table-cell";

const isTeamLifecycleEntry = ({ type }: AuditEntry) =>
  type === "teamDelete" || type === "teamRestore";

function Entries({
  search,
  entries,
}: {
  search: AuditLogSearch;
  entries: ReturnType<typeof useAuditEntries>;
}) {
  const queryClient = useQueryClient();
  const options = auditEntriesQuery(auditEntriesQueryOf(search), search);
  const validation = isProblem(entries.error, "validation")
    ? ValidationProblem.safeParse(entries.error.problem)
    : null;
  const expired =
    validation?.success === true &&
    validation.data.errors.some(
      (issue) => issue.in === "query" && issue.pointer === "/cursor",
    );
  const [added, setAdded] = useState<{
    count: number;
    first: string | undefined;
  } | null>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const fallbackRef = useRef<HTMLDivElement>(null);
  const loadMoreFocused = useRef(false);
  useLayoutEffect(() => {
    if (
      entries.isError &&
      loadMoreFocused.current &&
      document.activeElement === document.body
    ) {
      document.querySelector<HTMLButtonElement>("[data-audit-retry]")?.focus();
      loadMoreFocused.current = false;
    }
  }, [entries.isError]);
  const [focusResult, setFocusResult] = useState<{
    control: HTMLButtonElement;
    first?: string | undefined;
  } | null>(null);
  useLayoutEffect(() => {
    if (!focusResult || entries.isFetching || entries.isPending) return;
    const { control, first } = focusResult;
    if (
      document.activeElement === control ||
      document.activeElement === document.body
    ) {
      const target = first
        ? tableRef.current?.querySelector<HTMLElement>(
            `[data-entry-id="${first}"]`,
          )
        : null;
      if (control.isConnected && !control.disabled) {
        control.focus();
      } else {
        (
          target ??
          document.querySelector<HTMLButtonElement>("[data-audit-retry]") ??
          tableRef.current ??
          fallbackRef.current
        )?.focus();
      }
    }
    setFocusResult(null);
  }, [focusResult, entries.isFetching, entries.isPending]);
  const { data: types } = useSuspenseQuery(auditEntryTypesQuery);
  const descriptions = new Map(
    types.map(({ type, description }) => [type, description]),
  );
  const names = useNames();
  const shown = entries.data?.pages.flatMap((page) => page.data) ?? [];
  const deletedTeams = useQuery({
    ...deletedTeamsQuery,
    enabled: shown.some(
      (entry) =>
        isTeamLifecycleEntry(entry) &&
        typeof entry.metadata.teamId === "string" &&
        !names.has(entry.metadata.teamId),
    ),
    staleTime: 0,
  });
  const lifecycleNames = new Map(names);
  if (deletedTeams.isSuccess && deletedTeams.isFetchedAfterMount)
    for (const { id, key, name } of deletedTeams.data)
      if (!lifecycleNames.has(id))
        lifecycleNames.set(id, `${key} · ${name} (${id})`);
  async function loadMore(button: HTMLButtonElement) {
    const hadFocus = document.activeElement === button;
    setAdded(null);
    const result = await entries.fetchNextPage({ cancelRefetch: false });
    const newRows = result.isFetchNextPageError
      ? []
      : (result.data?.pages.flatMap((page) => page.data).slice(shown.length) ??
        []);
    if (!result.isFetchNextPageError)
      setAdded({ count: newRows.length, first: newRows[0]?.id });
    if (hadFocus)
      setFocusResult({
        control: button,
        first: result.hasNextPage ? undefined : newRows[0]?.id,
      });
  }

  async function retry(button: HTMLButtonElement, reload: boolean) {
    const hadFocus = document.activeElement === button;
    if (reload)
      await queryClient.resetQueries({
        queryKey: options.queryKey,
        exact: true,
      });
    else await entries.refetch();
    if (hadFocus) setFocusResult({ control: button });
  }

  if (entries.isPending) return null;
  if (entries.isError && entries.data === undefined)
    return (
      <div ref={fallbackRef} tabIndex={-1}>
        <FormAlert>
          <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {entries.error.message}
            <Button
              data-audit-retry
              onClick={(event) => void retry(event.currentTarget, false)}
            >
              Try again
            </Button>
          </span>
        </FormAlert>
      </div>
    );
  if (shown.length === 0 && !entries.isError) {
    return (
      <div ref={fallbackRef} tabIndex={-1}>
        {!hasAuditLogFilter(search) ? (
          <EmptyState title="No audit entries">
            Sign-ins and changes by admins appear here.
          </EmptyState>
        ) : (
          <EmptyState title="No audit entries match the filters">
            Change or remove a filter to see more entries.
          </EmptyState>
        )}
      </div>
    );
  }
  return (
    <div className="@container grid gap-3">
      <div className={`${rows} overflow-x-auto`}>
        <table
          ref={tableRef}
          tabIndex={-1}
          aria-label="Audit log"
          className="w-full text-left text-[13px]"
        >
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
                names={isTeamLifecycleEntry(entry) ? lifecycleNames : names}
              />
            ))}
          </tbody>
        </table>
      </div>
      <div className="sr-only" aria-live="polite">
        {added === null
          ? ""
          : `${added.count} ${added.count === 1 ? "entry" : "entries"} added.`}
      </div>
      {entries.isError ? (
        <FormAlert>
          <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {expired
              ? "The list changed. Reload from the first page to see the current entries."
              : entries.error?.message}
            {expired ? (
              <Button
                data-audit-retry
                onClick={(event) => void retry(event.currentTarget, true)}
              >
                Reload from first page
              </Button>
            ) : (
              <Button
                data-audit-retry
                disabled={entries.isFetching}
                onClick={(event) =>
                  entries.isFetchNextPageError
                    ? void loadMore(event.currentTarget)
                    : void retry(event.currentTarget, false)
                }
              >
                Try again
              </Button>
            )}
          </span>
        </FormAlert>
      ) : entries.hasNextPage ? (
        <div>
          <Button
            aria-disabled={entries.isFetching}
            className="aria-disabled:opacity-50"
            onFocus={() => {
              loadMoreFocused.current = true;
            }}
            onBlur={() => {
              loadMoreFocused.current = false;
            }}
            onClick={(event) => {
              if (!entries.isFetching) void loadMore(event.currentTarget);
            }}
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
    <tr
      data-entry-id={entry.id}
      tabIndex={-1}
      className="border-line border-b last:border-b-0"
    >
      <td className={`${cell} @xl:whitespace-nowrap`}>
        <When at={entry.createdAt} className="text-ink-muted" />
      </td>
      <td className={`${cell} font-mono text-xs @xl:[&_wbr]:hidden`}>
        <span title={description}>
          <TypeName type={entry.type} />
        </span>
      </td>
      <td className={cell}>
        {entry.systemActorId ? (
          <span className="font-medium">System</span>
        ) : entry.actor === null ? (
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
