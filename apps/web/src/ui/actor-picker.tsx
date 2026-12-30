import type { ActorId } from "@resolay/schema";
import { type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import { hits } from "../people-search.ts";
import { composing } from "../shell-keys.ts";
import {
  duplicateNames,
  type EligibleActor,
  type useTeamActors,
} from "../team-actors.ts";
import { useActorText } from "./actor-name.tsx";
import { focusMenuStart, MenuItem, MenuLabel, MenuSeparator } from "./menu.tsx";

const limit = 50;

export function DelegateOptions({
  members,
  others,
  prefix = "",
}: ReturnType<typeof useTeamActors> & { prefix?: string }) {
  const actorText = useActorText();
  const people = members.filter((actor) => actor.kind === "human");
  const agents = members.filter((actor) => actor.kind === "agent");
  const both = (people.length > 0 || others.length > 0) && agents.length > 0;
  const duplicates = duplicateNames([...members, ...others]);
  const option = ({ id, handle, displayName }: EligibleActor) => {
    const name = prefix + actorText(id);
    return (
      <option key={id} value={id}>
        {duplicates.has(displayName) ? `${name} (@${handle})` : name}
      </option>
    );
  };
  const group = (label: string, list: readonly EligibleActor[]) =>
    !list.length ? null : both ? (
      <optgroup label={label}>{list.map(option)}</optgroup>
    ) : (
      list.map(option)
    );
  return (
    <>
      {group("People", people)}
      {others.length > 0 && (
        <optgroup label="Not in this team">{others.map(option)}</optgroup>
      )}
      {group("Agents", agents)}
    </>
  );
}

export function ActorChoices({
  actors,
  others = [],
  current,
  emptyLabel = "Unassigned",
  emptyMessage,
  onChoose,
  showHandles = false,
  groupAgents,
}: {
  actors: readonly EligibleActor[];
  others?: readonly EligibleActor[];
  current?: ActorId | null;
  emptyLabel?: string;
  emptyMessage?: string;
  onChoose: (id: ActorId | null) => void;
  showHandles?: boolean;
  groupAgents?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const startRef = useRef<HTMLDivElement>(null);
  const all = [...actors, ...others];
  const gone = current && !all.some(({ id }) => id === current);
  const searchable =
    query !== "" || gone || all.length > limit || searchFocused;
  const duplicates = duplicateNames([...actors, ...others]);
  useLayoutEffect(
    () => focusMenuStart(searchable ? inputRef.current : startRef.current),
    [searchable],
  );
  const q = query.trim().toLowerCase();
  const shown = (
    q ? hits(all, q, (a) => `${a.displayName} ${a.handle}`) : actors
  ).slice(0, limit);
  const outside = q ? [] : others.slice(0, limit - shown.length);
  const isAgent = (actor: EligibleActor) =>
    groupAgents && actor.kind === "agent";
  const people = shown.filter((actor) => !isAgent(actor));
  const extra = outside.filter((actor) => !isAgent(actor));
  const agents = [...shown, ...outside].filter(isAgent);
  const firstId = q ? (people[0]?.id ?? agents[0]?.id) : undefined;
  const up = (e: KeyboardEvent) => {
    if (searchable && e.key === "ArrowUp") {
      e.preventDefault();
      inputRef.current?.focus();
    }
  };
  const render = (list: readonly EligibleActor[]) =>
    list.map(({ id, displayName, handle }) => (
      <MenuItem
        key={id}
        current={id === current}
        ref={id === current ? startRef : undefined}
        onSelect={() => onChoose(id)}
        onKeyDown={id === firstId ? up : undefined}
      >
        <span className="truncate" title={displayName}>
          {displayName}
        </span>
        {q && others.some((a) => a.id === id) && (
          <span aria-hidden>Not in this team</span>
        )}
        {(showHandles || duplicates.has(displayName)) && (
          <span
            className="ml-auto max-w-1/2 truncate text-ink-muted text-xs"
            title={`@${handle}`}
          >
            @{handle}
          </span>
        )}
      </MenuItem>
    ));
  const note = q ? "No matching people." : emptyMessage;
  return (
    <>
      {searchable && (
        <input
          ref={inputRef}
          type="search"
          aria-label="Filter people"
          placeholder="Filter people…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onFocus={() => setSearchFocused(true)}
          onBlur={() => setSearchFocused(false)}
          onKeyDown={(e) => {
            if (composing(e.nativeEvent)) return e.stopPropagation();
            if (e.key !== "ArrowDown")
              return e.key !== "Escape" && e.stopPropagation();
            e.preventDefault();
            e.currentTarget
              .closest('[role="menu"]')
              ?.querySelector<HTMLElement>('[role="menuitem"]')
              ?.focus();
          }}
          className="sticky top-0 mb-1 h-8 w-full rounded-md border border-field-boundary bg-surface px-2 text-xs text-ink placeholder:text-ink-muted"
        />
      )}
      {!q && (
        <MenuItem
          current={current === null}
          ref={current === null ? startRef : undefined}
          onSelect={() => onChoose(null)}
          onKeyDown={up}
        >
          {emptyLabel ?? "Unassigned"}
        </MenuItem>
      )}
      {render(people)}
      {extra.length > 0 && (
        <>
          <MenuSeparator />
          <MenuLabel>Not in this team</MenuLabel>
          {render(extra)}
        </>
      )}
      {agents.length > 0 && <MenuLabel>Agents</MenuLabel>}
      {render(agents)}
      {shown.length + outside.length === 0 && note && (
        <p className="px-2 py-1.5 text-xs text-ink-muted">{note}</p>
      )}
    </>
  );
}
