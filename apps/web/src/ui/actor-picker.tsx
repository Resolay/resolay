import type { ActorId, Project, ProjectMember } from "@resolay/schema";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";
import { actorsQuery, meQuery } from "../api.ts";
import { eligibleActors } from "../team-actors.ts";
import { MenuItem, MenuLabel, MenuSeparator } from "./menu.tsx";

type ListedActor = { id: ActorId; displayName: string; handle: string };
const visibleLimit = 50;

export function useTeamActors(
  project: Project | null,
  members: readonly ProjectMember[],
  enabled: boolean,
  excludeIds?: readonly (ActorId | null)[],
) {
  const { data: me } = useSuspenseQuery(meQuery);
  const pub = project?.visibility === "public";
  const actors = useQuery({ ...actorsQuery, enabled: enabled && pub });
  const groups = eligibleActors(
    project?.visibility ?? "private",
    members.map(({ actor }) => actor),
    actors.data ?? [],
    me.id,
    excludeIds,
  );
  return {
    groups,
    loading: enabled && pub && (actors.isPending || actors.isFetching),
  };
}

export function ActorChoices({
  actors,
  others = [],
  emptyLabel,
  emptyMessage,
  onChoose,
  showHandles = false,
}: {
  actors: readonly ListedActor[];
  others?: readonly ListedActor[];
  emptyLabel?: string;
  emptyMessage?: string;
  onChoose: (id: ActorId | null) => void;
  showHandles?: boolean;
}) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const match = (a: ListedActor) =>
    a.displayName.toLowerCase().includes(q) ||
    a.handle.toLowerCase().includes(q);
  const m = q ? actors.filter(match) : actors;
  const o = q ? others.filter(match) : others;
  const cap =
    q || o.length === 0
      ? visibleLimit
      : Math.max(1, visibleLimit - Math.min(o.length, 10));
  const shownMembers = m.slice(0, cap);
  const shownOthers = o.slice(
    0,
    Math.max(0, visibleLimit - shownMembers.length),
  );
  const render = (list: readonly ListedActor[]) =>
    list.map(({ id, displayName, handle }) => (
      <MenuItem key={id} onSelect={() => onChoose(id)}>
        <span className="truncate" title={displayName}>
          {displayName}
        </span>
        {showHandles && (
          <span
            className="ml-auto max-w-1/2 truncate text-ink-muted text-xs"
            title={`@${handle}`}
          >
            @{handle}
          </span>
        )}
      </MenuItem>
    ));
  const showEmpty = emptyLabel !== undefined && q === "";
  const note = q ? "No matching people." : emptyMessage;
  return (
    <>
      {actors.length + others.length > visibleLimit && (
        <div className="sticky top-0 bg-surface p-1">
          <input
            ref={(input) => input?.focus()}
            type="search"
            aria-label="Filter people"
            placeholder="Filter people…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                event.currentTarget
                  .closest('[role="menu"]')
                  ?.querySelector<HTMLElement>('[role="menuitem"]')
                  ?.focus();
              } else if (event.key !== "Escape") event.stopPropagation();
            }}
            className="h-8 w-full rounded-md border border-field-boundary bg-surface px-2 text-xs text-ink placeholder:text-ink-muted"
          />
        </div>
      )}
      {showEmpty && (
        <MenuItem onSelect={() => onChoose(null)}>{emptyLabel}</MenuItem>
      )}
      {render(shownMembers)}
      {shownOthers.length > 0 && (
        <>
          {(shownMembers.length > 0 || showEmpty) && <MenuSeparator />}
          <MenuLabel>Not in this team</MenuLabel>
          {render(shownOthers)}
        </>
      )}
      {shownMembers.length === 0 && shownOthers.length === 0 && note && (
        <p className="px-2 py-1.5 text-xs text-ink-muted">{note}</p>
      )}
    </>
  );
}
